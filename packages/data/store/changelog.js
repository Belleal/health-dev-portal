/*
 * health-dev-portal — the developer portal of the Bulgarian National Health Information System (НЗИС).
 * Copyright © 2026 the health-dev-portal contributors
 *
 * Licensed under the EUPL, Version 1.2 or – as soon they will be approved by the European Commission – subsequent
 * versions of the EUPL (the "Licence"); you may not use this work except in compliance with the Licence.
 * You may obtain a copy of the Licence at:
 *
 *     https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the Licence is distributed
 * on an "AS IS" basis, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the Licence for the specific language governing permissions and limitations under the Licence.
 *
 * SPDX-License-Identifier: EUPL-1.2
 */

const crypto = require( "node:crypto" );
const { ConstraintError, MAX_PARAMETERS, insertStatements } = require( "#database" );
const { guardStatements, reviewStatement, staleStatement } = require( "#schema" );
const { readContent } = require( "#targets" );
const { FrozenVersionError, UnderReviewError, editLogStatement, findVersion, loadVersion, storeVersion } = require( "#versions" );
const { compareContents } = require( "@health-dev-portal/spec-model/differences" );
const { CHANGE_CATEGORY, CHANGE_ORIGIN, RELEASE_STATUS, STAGE } = require( "@health-dev-portal/spec-model/kinds" );
const { compareNumbers } = require( "@health-dev-portal/spec-model/numbers" );

const ENTRY_COLUMNS = [ "id", "version_id", "position_no", "category", "origin", "text_bg", "text_en", "source" ];

// A version edited without pause changes under its refresh; past this, it gives way to the writes that overtook it.
const ATTEMPTS = 3;

const asJson = ( value ) => value === null || value === undefined ? null : JSON.stringify( value );

// An entry goes after the version's last, its place taken in the statement itself, so two writers never share one.
// PostgreSQL types the selected parameters from the columns they go into (measured with pg 8.23.1 on PostgreSQL 18).
// A difference another refresh has just entered is left as that refresh wrote it, under the one-per-difference index.
const insertEntry = ( versionId, entry ) => ( {
    sql: `INSERT INTO changelog_entries ( id, version_id, position_no, category, origin, target_kind, target_identity, before_value, after_value, text_bg, text_en,
        difference_key ) SELECT ?, ?, COALESCE( MAX( position_no ), -1 ) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM changelog_entries WHERE version_id = ?
        ON CONFLICT DO NOTHING`,
    params: [ entry.id, versionId, entry.category, entry.origin, entry.target, entry.identity, entry.before, entry.after, entry.textBg, entry.textEn, entry.key, versionId ]
} );

// The new entries one statement carries: the k-th binds twelve values, and the version and key of each of the k - 1 before
// it once more, so r of them bind 12r + r(r - 1). Five, at 100.
const NEW_PER_STATEMENT = ( () => {
    let rows = 1;
    while ( 12 * ( rows + 1 ) + ( rows + 1 ) * rows <= MAX_PARAMETERS ) {
        rows += 1;
    }
    return rows;
} )();

// A refresh's new entries, several to a statement, each placed as `insertEntry` places it. One INSERT each made the refresh
// of a CL011 upload's 800 new differences a batch of about 1 s on PostgreSQL, and of a change to every entry 39,005
// statements and 49 to 51 s; five to a statement, 0.36 s and 17 to 18 s (plan 9b, Task 4c).
//
// Row k goes k places after the version's last, less the earlier rows of its statement whose difference already has an
// entry: ON CONFLICT DO NOTHING skips those, and a skipped insert takes no place. Both are counted in the statement itself,
// under the batch's lock, never from a read before it. A database that computes every row against the table as it stood
// before the statement (PostgreSQL), and one that computes each after the rows before it went in, give the same places:
// whatever an earlier row added to the last place, it added to the count too. Measured identical to one INSERT each, on
// both databases, with entries already there at a statement's start, middle and end; a plain last place plus one per row
// gave every row of a statement the same place on both.
//
// Each earlier key is counted by an equality on the whole of the one-per-difference index, which both databases answer
// from it. Counted by one `difference_key IN ( … )`, PostgreSQL, its statistics taken before the batch, read every entry
// the version had so far through the place index instead, once per row: CL011's 39,005 new entries took 147 to 150 s.
const newEntryStatements = ( versionId, entries ) => {
    // A difference named twice is entered once: the second insert's conflict with the first skipped it.
    const once = [];
    const seen = new Set();
    for ( const entry of entries ) {
        if ( !seen.has( entry.key ) ) {
            seen.add( entry.key );
            once.push( entry );
        }
    }
    const statements = [];
    for ( let start = 0; start < once.length; start += NEW_PER_STATEMENT ) {
        const chunk = once.slice( start, start + NEW_PER_STATEMENT );
        const params = [];
        const rows = chunk.map( ( entry, index ) => {
            const earlier = chunk.slice( 0, index );
            const skipped = earlier.map( () => " - ( SELECT COUNT( * ) FROM changelog_entries WHERE version_id = ? AND difference_key = ? )" ).join( "" );
            params.push( entry.id, versionId, versionId, ...earlier.flatMap( ( one ) => [ versionId, one.key ] ), entry.category, entry.origin, entry.target, entry.identity,
                entry.before, entry.after, entry.textBg, entry.textEn, entry.key );
            return `( ?, ?, ( SELECT COALESCE( MAX( position_no ), -1 ) FROM changelog_entries WHERE version_id = ? ) + ${ index + 1 }${ skipped }, ?, ?, ?, ?, ?, ?, ?, ?, ? )`;
        } );
        statements.push( { sql: `INSERT INTO changelog_entries ( id, version_id, position_no, category, origin, target_kind, target_identity, before_value, after_value, text_bg,
            text_en, difference_key ) VALUES ${ rows.join( ", " ) } ON CONFLICT DO NOTHING`, params: params } );
    }
    return statements;
};

// An editor's change to a detected entry makes it theirs (plan 6a, decision 9), in the statement itself: read first, a
// refresh in between could delete the detected entry and the change land on nothing.
const DETECTED = `origin = '${ CHANGE_ORIGIN.DETECTED }'`;
const BY_EDITOR = `origin = CASE WHEN ${ DETECTED } THEN '${ CHANGE_ORIGIN.EDITED }' ELSE origin END`;

// Every write to an entry raises its revision, in the statement itself: a correction made on what an editor read is then
// refused once anything has changed the entry since, however it was changed (an editor's save, a refresh after an upload).
const REVISE = "revision = revision + 1";

const categoryOf = ( category ) => {
    if ( !Object.values( CHANGE_CATEGORY ).includes( category ) ) {
        throw new TypeError( `"${ category }" is not a change category: ${ Object.values( CHANGE_CATEGORY ).join( ", " ) } are.` );
    }
    return category;
};

// Runs a changelog write behind the version's lock and frozen guard. An editor's write is refused under review too, as
// the approver reviews the changelog as submitted (design record §7.4); the portal's own refresh is not.
const guarded = async ( db, versionId, statements, byEditor = false ) => {
    if ( byEditor ) {
        const release = await db.get( "SELECT r.status FROM versions v JOIN releases r ON r.id = v.release_id WHERE v.id = ?", [ versionId ] );
        if ( release && release.status === RELEASE_STATUS.REVIEW ) {
            throw new UnderReviewError( versionId );
        }
    }
    try {
        return await db.batch( [ ...guardStatements( versionId ), ...( byEditor ? [ reviewStatement( versionId ) ] : [] ), ...statements ] );
    } catch ( error ) {
        if ( error instanceof ConstraintError && error.constraint === "write_guard" ) {
            throw new FrozenVersionError( versionId );
        }
        if ( error instanceof ConstraintError && error.constraint === "review_guard" ) {
            throw new UnderReviewError( versionId );
        }
        throw error;
    }
};

// One change to one entry, refused when the entry is gone.
const entryWrite = async ( db, entryId, set, params ) => {
    const entry = await db.get( "SELECT version_id FROM changelog_entries WHERE id = ?", [ entryId ] );
    if ( !entry ) {
        throw new RangeError( `There is no changelog entry ${ entryId }.` );
    }
    const results = await guarded( db, entry.version_id, [ { sql: `UPDATE changelog_entries SET ${ set }, ${ REVISE } WHERE id = ?`, params: [ ...params, entryId ] } ], true );
    if ( results[ results.length - 1 ].changes === 0 ) {
        throw new RangeError( `There is no changelog entry ${ entryId }.` );
    }
};

// The statements that make a version's difference entries match its differences (plan 6a, decision 9).
const reconcile = ( versionId, differences, entries ) => {
    const byKey = new Map( entries.map( ( entry ) => [ entry.difference_key, entry ] ) );
    const added = [];
    const statements = [];
    const counts = { added: 0, updated: 0, removed: 0, flagged: 0 };
    for ( const difference of differences ) {
        const before = asJson( difference.before );
        const after = asJson( difference.after );
        const entry = byKey.get( difference.key );
        if ( !entry ) {
            added.push( { id: crypto.randomUUID(), category: difference.category, origin: CHANGE_ORIGIN.DETECTED, target: difference.target, identity: difference.identity,
                before: before, after: after, textBg: null, textEn: null, key: difference.key } );
            counts.added += 1;
            continue;
        }
        byKey.delete( difference.key );
        const category = entry.origin === CHANGE_ORIGIN.DETECTED ? difference.category : entry.category;
        if ( entry.before_value !== before || entry.after_value !== after || entry.category !== category || entry.flagged !== 0
            || entry.target_kind !== difference.target || entry.target_identity !== difference.identity ) {
            // A detected entry's category follows the difference; one the editor set stays theirs — decided in the statement,
            // since the editor may take the entry over after it was read.
            statements.push( { sql: `UPDATE changelog_entries SET category = CASE WHEN ${ DETECTED } THEN ? ELSE category END, target_kind = ?, target_identity = ?,
                before_value = ?, after_value = ?, flagged = 0, ${ REVISE } WHERE id = ?`, params: [ difference.category, difference.target, difference.identity, before, after, entry.id ] } );
            counts.updated += 1;
        }
    }
    // What is left names a difference that is gone: detected, it goes; the editor's, it is flagged for them to judge. Read
    // as detected, an entry the editor explained in the meantime was deleted with its explanation (final review, I1), so
    // each statement holds only for the origin the entry has when it runs.
    for ( const entry of byKey.values() ) {
        if ( entry.origin === CHANGE_ORIGIN.DETECTED ) {
            statements.push( { sql: `DELETE FROM changelog_entries WHERE id = ? AND ${ DETECTED }`, params: [ entry.id ] } );
            counts.removed += 1;
        }
        if ( entry.origin === CHANGE_ORIGIN.DETECTED || entry.flagged === 0 ) {
            statements.push( { sql: `UPDATE changelog_entries SET flagged = 1, ${ REVISE } WHERE id = ? AND NOT ${ DETECTED } AND flagged = 0`, params: [ entry.id ] } );
            counts.flagged += entry.origin === CHANGE_ORIGIN.DETECTED ? 0 : 1;
        }
    }
    // The new entries go first, as they did among the updates, which move no entry's place: before the deletes, which could
    // lower the last place they are numbered from.
    return { statements: [ ...newEntryStatements( versionId, added ), ...statements ], counts: counts };
};

/**
 * Brings a version's changelog up to date with its content (design record §7.5, plan 6a decision 9): its differences from
 * its base — from nothing, for a new spec — each have one entry under their key.
 * - A new difference adds a `detected` entry.
 * - A difference that changed updates its entry's values, and keeps the category and text the editor gave it.
 * - A difference that is gone removes a `detected` entry, and flags one the editor edited.
 * Imported and editor's entries name no difference, and are never touched. One batch writes it behind the lock, the
 * frozen guard and the stale check, so it never records the differences of content that has since changed. Overtaken by
 * later writes three times, it gives way: each of those refreshes in its turn.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @returns {Promise<{added: number, updated: number, removed: number, flagged: number, superseded?: boolean}>}
 *     `superseded` when it gave way and wrote nothing.
 * @throws {FrozenVersionError} When the version is frozen.
 * @throws {RangeError} When there is no such version.
 * @public
 */
module.exports.refreshChangelog = async ( db, versionId ) => refresh( db, versionId, null );

/**
 * `refreshChangelog` right after a content write, given what the write wrote: while the version's hash is still the one
 * written, the content is the one given, not read back. Read back, CL011's 39,012 rows took 0.4 s of every edit (plan 9b,
 * Task 4b); once another write has changed the hash, it is read as `refreshChangelog` reads it.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @param {{hash: string, content: function(): import( "#definitions" ).VersionContent}} written The hash written, and the
 *     content it is the hash of, made when it is needed.
 * @returns {Promise<{added: number, updated: number, removed: number, flagged: number, superseded?: boolean}>} As
 *     `refreshChangelog` gives.
 * @throws {FrozenVersionError} When the version is frozen.
 * @throws {RangeError} When there is no such version.
 * @private
 */
module.exports.refreshWritten = async ( db, versionId, written ) => refresh( db, versionId, written );

// The version as `loadVersion` gives the fields a refresh reads, its content taken from what was written when the version
// still holds it: equal hashes are equal content, which the batch's stale check holds to.
const currentVersion = async ( db, versionId, written ) => {
    if ( written ) {
        const row = await db.get( "SELECT s.kind, v.base_id, v.content_hash FROM versions v JOIN specs s ON s.id = v.spec_id WHERE v.id = ?", [ versionId ] );
        if ( row && row.content_hash !== null && row.content_hash === written.hash ) {
            return { kind: row.kind, base: row.base_id, contentHash: row.content_hash, content: written.content() };
        }
    }
    return loadVersion( db, versionId );
};

const refresh = async ( db, versionId, written ) => {
    for ( let attempt = 1; attempt <= ATTEMPTS; attempt += 1 ) {
        const version = await currentVersion( db, versionId, written );
        if ( !version ) {
            throw new RangeError( `There is no version ${ versionId }.` );
        }
        if ( version.content === null ) {
            return { added: 0, updated: 0, removed: 0, flagged: 0 };
        }
        // A base in implementation is compared as approved: as stored, its pending changes showed in this version's
        // changelog as changes the editor never made (final review of plan 6b, I2).
        const base = version.base ? await readContent( db, version.base ) : null;
        const differences = compareContents( version.kind, base, version.content );
        const entries = await db.all( `SELECT id, category, origin, target_kind, target_identity, before_value, after_value, flagged, difference_key FROM changelog_entries
            WHERE version_id = ? AND difference_key IS NOT NULL`, [ versionId ] );
        const { statements, counts } = reconcile( versionId, differences, entries );
        try {
            await guarded( db, versionId, [ staleStatement( versionId, version.contentHash ), ...statements ] );
            return counts;
        } catch ( error ) {
            if ( !( error instanceof ConstraintError && error.constraint === "stale_guard" ) ) {
                throw error;
            }
        }
    }
    // Thrown, it told an edit that had been written that it had failed, and a retry inserted twice (final review).
    return { added: 0, updated: 0, removed: 0, flagged: 0, superseded: true };
};

/**
 * Corrects an entry's category or text. A detected entry becomes `edited`, and from then on keeps what the editor gave
 * it however its difference changes (plan 6a, decision 9).
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} entryId
 * @param {{category?: string, textBg?: string|null, textEn?: string|null}} changes Only what is given changes.
 * @returns {Promise<void>}
 * @throws {FrozenVersionError} When the entry's version is frozen.
 * @throws {UnderReviewError} When its release is under review.
 * @throws {RangeError} When there is no such entry.
 * @throws {TypeError} For a category that is none.
 * @public
 */
module.exports.editChangelogEntry = async ( db, entryId, changes ) => {
    const set = [ BY_EDITOR ];
    const params = [];
    for ( const [ field, column, check ] of [ [ "category", "category", categoryOf ], [ "textBg", "text_bg", ( text ) => text ], [ "textEn", "text_en", ( text ) => text ] ] ) {
        if ( changes[ field ] !== undefined ) {
            set.push( `${ column } = ?` );
            params.push( check( changes[ field ] ) );
        }
    }
    await entryWrite( db, entryId, set.join( ", " ), params );
};

/**
 * Drops an entry: it stays in the changelog, marked dropped, and the editor's decision with it.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} entryId
 * @returns {Promise<void>}
 * @throws {FrozenVersionError} When the entry's version is frozen.
 * @throws {UnderReviewError} When its release is under review.
 * @throws {RangeError} When there is no such entry.
 * @public
 */
module.exports.dropChangelogEntry = async ( db, entryId ) => entryWrite( db, entryId, `dropped = 1, ${ BY_EDITOR }`, [] );

/**
 * Takes back a drop.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} entryId
 * @returns {Promise<void>}
 * @throws {FrozenVersionError} When the entry's version is frozen.
 * @throws {UnderReviewError} When its release is under review.
 * @throws {RangeError} When there is no such entry.
 * @public
 */
module.exports.restoreChangelogEntry = async ( db, entryId ) => entryWrite( db, entryId, `dropped = 0, ${ BY_EDITOR }`, [] );

/**
 * Adds an entry the editor writes, after the version's others. It names no difference, so no edit takes it away.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @param {{category: string, textBg: string|null, textEn: string|null, target?: string, identity?: string}} entry
 * @returns {Promise<string>} The new entry's ID.
 * @throws {FrozenVersionError} When the version is frozen.
 * @throws {UnderReviewError} When its release is under review.
 * @throws {RangeError} When there is no such version.
 * @throws {TypeError} For a category that is none.
 * @public
 */
module.exports.addChangelogEntry = async ( db, versionId, entry ) => {
    const category = categoryOf( entry.category );
    if ( !await db.get( "SELECT id FROM versions WHERE id = ?", [ versionId ] ) ) {
        throw new RangeError( `There is no version ${ versionId }.` );
    }
    const id = crypto.randomUUID();
    await guarded( db, versionId, [ insertEntry( versionId, { id: id, category: category, origin: CHANGE_ORIGIN.EDITOR, target: entry.target || null,
        identity: entry.identity || null, before: null, after: null, textBg: entry.textBg === undefined ? null : entry.textBg,
        textEn: entry.textEn === undefined ? null : entry.textEn, key: null } ) ], true );
    return id;
};

/**
 * A correction refused because its entry is no longer at the revision it was made against: someone saved it, or a refresh
 * after an upload changed it, since the editor read it (plan 9b). Nothing of the correction's batch is written.
 *
 * @public
 */
class StaleEntryError extends Error {

    /**
     * @param {string} entry The entry's ID.
     * @param {number} revision The revision the correction was made against.
     */
    constructor( entry, revision ) {
        super( `Changelog entry ${ entry } is no longer at revision ${ revision }: it changed since it was read.` );
        this.name = "StaleEntryError";
        this.entry = entry;
        this.revision = revision;
    }
}
module.exports.StaleEntryError = StaleEntryError;

// Holds for an entry only at the revision it was read at, and fails the batch under `edit_guard` otherwise. An entry that
// is gone fails it too: a detected one a refresh removed has no revision left to be at, and the write would otherwise
// land on nothing without a word.
const revisionStatement = ( entryId, revision ) => ( {
    sql: "INSERT INTO write_guards ( reason ) SELECT 'edit' WHERE NOT EXISTS ( SELECT 1 FROM changelog_entries WHERE id = ? AND revision = ? )",
    params: [ entryId, revision ]
} );

const CORRECTABLE = Object.freeze( [ [ "category", "category", categoryOf ], [ "textBg", "text_bg", ( text ) => text ], [ "textEn", "text_en", ( text ) => text ],
    [ "dropped", "dropped", ( dropped ) => dropped ? 1 : 0 ] ] );

/**
 * Applies an editor's corrections to a version's changelog in one batch, all or nothing, and records who made them. Each
 * correction of an entry names the revision the editor read it at, and is refused once the entry is no longer at it, so
 * nothing is overwritten unseen. The check is made inside the batch, under the version's lock, where no other writer can
 * come between it and the write. As the per-entry functions do, it makes a detected entry the editor's, and it refuses
 * a frozen version and one under review.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @param {Array<{entry: string, revision: number, category?: string, textBg?: string|null, textEn?: string|null, dropped?: boolean}
 *     |{add: {category: string, textBg: string|null, textEn: string|null, target?: string, identity?: string}}>} corrections
 *     An entry's correction changes only the fields it gives; an `add` writes a new entry after the others. At most one
 *     correction per entry.
 * @param {{actor: string, now: Date}} options Who corrects, and when: recorded in the version's edit log as
 *     `{ changelog: corrections }`.
 * @returns {Promise<void>}
 * @throws {StaleEntryError} When an entry is no longer at its revision, or is gone; nothing is written.
 * @throws {FrozenVersionError} When the version is frozen.
 * @throws {UnderReviewError} When its release is under review.
 * @throws {RangeError} When there is no such version, or an entry is in another one.
 * @throws {TypeError} For no author, corrections that are none, a category that is none, or an entry corrected twice.
 * @public
 */
module.exports.correctChangelog = async ( db, versionId, corrections, options ) => {
    // Required here: #editing requires this module for its refresh, and each destructuring the other at load would get an empty export.
    const author = require( "#editing" ).authorOf( options );
    if ( !Array.isArray( corrections ) ) {
        throw new TypeError( "Corrections are an array." );
    }
    if ( !await db.get( "SELECT id FROM versions WHERE id = ?", [ versionId ] ) ) {
        throw new RangeError( `There is no version ${ versionId }.` );
    }
    const checks = [];
    const writes = [];
    const read = new Map();
    for ( const correction of corrections ) {
        if ( !correction || typeof correction !== "object" ) {
            throw new TypeError( "A correction is an object: an entry's changes, or an entry to add." );
        }
        if ( correction.add ) {
            const entry = correction.add;
            writes.push( insertEntry( versionId, { id: crypto.randomUUID(), category: categoryOf( entry.category ), origin: CHANGE_ORIGIN.EDITOR, target: entry.target || null,
                identity: entry.identity || null, before: null, after: null, textBg: entry.textBg === undefined ? null : entry.textBg,
                textEn: entry.textEn === undefined ? null : entry.textEn, key: null } ) );
            continue;
        }
        if ( typeof correction.entry !== "string" || !Number.isInteger( correction.revision ) ) {
            throw new TypeError( "A correction of an entry names it and the revision it was read at: { entry, revision, ... }." );
        }
        if ( read.has( correction.entry ) ) {
            throw new TypeError( `Entry ${ correction.entry } is corrected twice in one save.` );
        }
        const row = await db.get( "SELECT version_id FROM changelog_entries WHERE id = ?", [ correction.entry ] );
        // An entry that is gone was deleted by a refresh since the editor read it (an upload reverted its difference): stale, so the
        // studio can say it changed. Only an entry that exists in another version is not this version's to correct.
        if ( !row ) {
            throw new StaleEntryError( correction.entry, correction.revision );
        }
        if ( row.version_id !== versionId ) {
            throw new RangeError( `Changelog entry ${ correction.entry } is not in version ${ versionId }.` );
        }
        read.set( correction.entry, correction.revision );
        const set = [ BY_EDITOR ];
        const params = [];
        for ( const [ field, column, check ] of CORRECTABLE ) {
            if ( correction[ field ] !== undefined ) {
                set.push( `${ column } = ?` );
                params.push( check( correction[ field ] ) );
            }
        }
        if ( set.length === 1 ) {
            throw new TypeError( `The correction of entry ${ correction.entry } changes nothing.` );
        }
        checks.push( revisionStatement( correction.entry, correction.revision ) );
        writes.push( { sql: `UPDATE changelog_entries SET ${ set.join( ", " ) }, ${ REVISE } WHERE id = ?`, params: [ ...params, correction.entry ] } );
    }
    if ( !corrections.length ) {
        return;
    }
    try {
        // Every check goes before the first write: each holds for the revisions as the batch found them, not as an earlier
        // correction of the same save left them.
        await guarded( db, versionId, [ ...checks, ...writes, editLogStatement( versionId, author, { changelog: corrections } ) ], true );
    } catch ( error ) {
        if ( error instanceof ConstraintError && error.constraint === "edit_guard" ) {
            for ( const [ entry, revision ] of read ) {
                const now = await db.get( "SELECT revision FROM changelog_entries WHERE id = ?", [ entry ] );
                if ( !now || now.revision !== revision ) {
                    throw new StaleEntryError( entry, revision );
                }
            }
            // Put back to its revision in between: the batch was refused all the same, and no entry can be named as the cause.
            throw new StaleEntryError( read.keys().next().value, read.values().next().value );
        }
        throw error;
    }
};

/**
 * Compares two dotted version numbers part by part as whole numbers. It lives in the model now, beside the numbers'
 * other rules (design record §7.2); the changelog and the migration keep reading it here.
 *
 * @method
 * @param {string} a
 * @param {string} b
 * @returns {number} Negative, zero or positive, as for `Array.prototype.sort`.
 * @public
 */
module.exports.compareNumbers = compareNumbers;

// One block per number, its notes in order. Nomenclatures 1.5.33 heads 1.3.12 twice; storing the blocks one by one
// would keep the first and drop the second as already imported.
const byNumber = ( history ) => {
    const merged = new Map();
    for ( const change of history ) {
        const found = merged.get( change.version );
        merged.set( change.version, found
            ? { ...found, stagingDate: found.stagingDate || change.stagingDate, productionDate: found.productionDate || change.productionDate, notes: [ ...found.notes, ...change.notes ] }
            : change );
    }
    return [ ...merged.values() ];
};

const datesOf = ( change ) => [
    ...( change.stagingDate ? [ { stage: STAGE.TESTING, enteredOn: change.stagingDate } ] : [] ),
    ...( change.productionDate ? [ { stage: STAGE.PRODUCTION, enteredOn: change.productionDate } ] : [] )
];

/**
 * Keeps a workbook's change notes as changelog entries (design record §2, §4.1, §4.7). Each change version's notes go to
 * the spec's version with that number, or, when `attach.number` matches, to `attach.version` — a development version,
 * which has no number yet. A number the spec does not hold becomes a retired version first, with no content and with
 * the dates the notes give. Entries are `imported`, their text Bulgarian as the workbooks write it and their English
 * recorded missing (§4.9). A version that already has imported entries gets none again.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} spec
 * @param {string} kind One of `SPEC_KIND`.
 * @param {import( "@health-dev-portal/spec-model/definitions" ).ChangeVersion[]} history
 * @param {{number: string, version: string}} [attach]
 * @returns {Promise<{retired: number, entries: number}>} What was added now.
 * @public
 */
module.exports.storeHistory = async ( db, spec, kind, history, attach ) => {
    let retired = 0;
    let entries = 0;
    for ( const change of byNumber( history ) ) {
        let target;
        if ( attach && attach.number === change.version ) {
            target = attach.version;
        } else {
            const found = await findVersion( db, spec, { number: change.version } );
            if ( found ) {
                target = found.id;
            } else {
                // Frozen as it is created: a retired version keeps only its changelog (design record §4.1).
                target = await storeVersion( db, { spec: spec, kind: kind, number: change.version, stage: STAGE.RETIRED, stages: datesOf( change ), frozen: true } );
                retired += 1;
            }
        }
        const kept = await db.get( "SELECT COUNT(*) AS n FROM changelog_entries WHERE version_id = ? AND origin = ?", [ target, CHANGE_ORIGIN.IMPORTED ] );
        if ( kept.n > 0 || change.notes.length === 0 ) {
            continue;
        }
        await db.batch( insertStatements( "changelog_entries", ENTRY_COLUMNS, change.notes.map( ( note, index ) => [ crypto.randomUUID(), target, index, note.category,
            CHANGE_ORIGIN.IMPORTED, note.text, null, JSON.stringify( note.source ) ] ) ) );
        entries += change.notes.length;
    }
    return { retired: retired, entries: entries };
};

const ENTRY_FIELDS = `e.id, e.version_id, e.position_no, e.category, e.origin, e.target_kind, e.target_identity, e.before_value, e.after_value, e.text_bg,
    e.text_en, e.dropped, e.flagged, e.difference_key, e.source, e.revision`;
const entryOf = ( row ) => ( { ...row, dropped: row.dropped === 1, flagged: row.flagged === 1, source: row.source === null ? null : JSON.parse( row.source ) } );

/**
 * One version's changelog entries in order, as `loadChangelog` gives them: what a round keeps as submitted (§7.4).
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @returns {Promise<Object[]>}
 * @public
 */
module.exports.loadEntries = async ( db, versionId ) => ( await db.all( `SELECT ${ ENTRY_FIELDS } FROM changelog_entries e WHERE e.version_id = ? ORDER BY e.position_no`,
    [ versionId ] ) ).map( entryOf );

/**
 * A page of one version's changelog entries, in order, as `loadEntries` gives them, and what every entry of the version says
 * of its texts and its flag, in the same order: what the studio counts for the whole changelog while it draws one page of it.
 * Drawn whole, a change to every entry of CL011 was 39,005 entries, each with a form for an editor, on one screen (plan 9b's
 * final review, I2). Ordered by position, an integer, which both databases order alike (design record §3.2); positions are
 * numbered under the version's lock, so no two entries of a version share one.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @param {{offset: number, limit: number}} page How many entries to pass over, and how many to give at most.
 * @returns {Promise<{entries: Object[], marks: Array<{textBg: string|null, textEn: string|null, flagged: boolean}>}>} `marks` has one
 *     item per entry of the version, so its length is how many there are.
 * @throws {TypeError} For an offset or a limit that is not a whole number from 0 (a limit from 1) to the largest PostgreSQL's int4 holds.
 * @public
 */
module.exports.loadEntryPage = async ( db, versionId, page ) => {
    const whole = ( value, least ) => Number.isInteger( value ) && value >= least && value <= 2147483647;
    if ( !page || !whole( page.offset, 0 ) || !whole( page.limit, 1 ) ) {
        throw new TypeError( "A page of a changelog is { offset, limit }, each a whole number: an offset from 0, a limit from 1." );
    }
    const entries = await db.all( `SELECT ${ ENTRY_FIELDS } FROM changelog_entries e WHERE e.version_id = ? ORDER BY e.position_no LIMIT ? OFFSET ?`,
        [ versionId, page.limit, page.offset ] );
    // Only the columns counted: the before and after values, the heavy part of an entry, are read for the page alone.
    const marks = await db.all( "SELECT text_bg, text_en, flagged FROM changelog_entries WHERE version_id = ? ORDER BY position_no", [ versionId ] );
    return { entries: entries.map( entryOf ), marks: marks.map( ( row ) => ( { textBg: row.text_bg, textEn: row.text_en, flagged: row.flagged === 1 } ) ) };
};

/**
 * A spec's changelog, newest first: a development version, then the numbered versions in descending order, each with
 * its entries in order (design record §7.10).
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} spec
 * @returns {Promise<Array<{version: string, number: string|null, stage: string, entries: Object[]}>>} An entry has its
 *     stored columns, with `source` parsed and `dropped` and `flagged` booleans; `before_value` and `after_value` are
 *     JSON.
 * @public
 */
module.exports.loadChangelog = async ( db, spec ) => {
    const versions = await db.all( "SELECT id, number, stage FROM versions WHERE spec_id = ?", [ spec ] );
    const rows = await db.all( `SELECT ${ ENTRY_FIELDS } FROM changelog_entries e JOIN versions v ON v.id = e.version_id WHERE v.spec_id = ? ORDER BY e.position_no`,
        [ spec ] );
    const log = new Map( versions.map( ( version ) => [ version.id, { version: version.id, number: version.number, stage: version.stage, entries: [] } ] ) );
    for ( const row of rows ) {
        log.get( row.version_id ).entries.push( entryOf( row ) );
    }
    return [ ...log.values() ].sort( ( a, b ) => {
        if ( a.number === null || b.number === null ) {
            return ( a.number === null ? 0 : 1 ) - ( b.number === null ? 0 : 1 );
        }
        return module.exports.compareNumbers( b.number, a.number );
    } );
};
