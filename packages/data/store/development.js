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

const { checkContent } = require( "@health-dev-portal/importer/check" );
const { createAnomaly } = require( "@health-dev-portal/spec-model/anomalies" );
const { compareContents } = require( "@health-dev-portal/spec-model/differences" );
const { ANOMALY_LEVEL, SPEC_KIND, STAGE } = require( "@health-dev-portal/spec-model/kinds" );
const { ConstraintError } = require( "#database" );
const { authorOf, recheckVersion } = require( "#editing" );
const { loadTargets, readContent } = require( "#targets" );
const { ensureSpec, findVersion, loadAnomalies, replaceContent, storeContent, storeVersion } = require( "#versions" );

// What a development version starts from, the most advanced first (design record §7.1).
const SOURCES = Object.freeze( [ STAGE.IMPLEMENTATION, STAGE.TESTING, STAGE.PRODUCTION ] );

const developing = ( db, spec ) => findVersion( db, spec, { stage: STAGE.DEVELOPMENT } );

const sourceOf = async ( db, spec ) => {
    for ( const stage of SOURCES ) {
        const found = await findVersion( db, spec, { stage: stage } );
        if ( found ) {
            return found;
        }
    }
    return null;
};

// A spec has one development version at most. Two starts at once both pass the first look; the one-per-stage index
// lets one through, and the other is told so as plainly as if it had come second.
const storeDevelopment = async ( db, input ) => {
    try {
        return await storeVersion( db, { ...input, number: null, stage: STAGE.DEVELOPMENT } );
    } catch ( error ) {
        if ( error instanceof ConstraintError && await developing( db, input.spec ) ) {
            throw new TypeError( `The spec ${ input.spec } already has a development version.`, { cause: error } );
        }
        throw error;
    }
};

/**
 * Starts a spec's next development version from its most advanced one — in implementation, else testing, else
 * production — with no number, that version as its base, and its content and anomalies copied, defects included
 * (design record §7.11): the content as others read it, so one in implementation without its pending changes (§7.4). The
 * copy is then checked as an edit is, which also writes its changelog.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {import( "#definitions" ).FileStore} store Where the blueprint catalogue is.
 * @param {string} spec
 * @returns {Promise<string>} The new version's ID.
 * @throws {TypeError} When the spec already has a development version.
 * @throws {RangeError} When it has no version with content to start from.
 * @public
 */
module.exports.startDevelopment = async ( db, store, spec ) => {
    if ( await developing( db, spec ) ) {
        throw new TypeError( `The spec ${ spec } already has a development version.` );
    }
    const source = await sourceOf( db, spec );
    // A version in implementation is copied as approved: copied as stored, its pending changes reached development before
    // anyone approved them (final review of plan 6b, I2). They arrive with their approval instead (§7.8).
    const content = source ? await readContent( db, source.id ) : null;
    if ( !content ) {
        throw new RangeError( `The spec ${ spec } has no version with content to start from.` );
    }
    const id = await storeDevelopment( db, { spec: spec, kind: source.kind, content: { ...content, version: null }, anomalies: await loadAnomalies( db, source.id ),
        base: source.id } );
    await recheckVersion( db, store, id );
    return id;
};

// What an upload's content is written with, in its own batch, until its check replaces it: blocking, so that a submission
// between the two is refused. Written with no anomaly at all, a submission there read none, and one whose batch came after the
// check passed the stale guard, which a check that folds nothing back leaves as it was: the version went under review with a
// blocking anomaly either way (plan 9b's final review, I1).
const UNCHECKED = Object.freeze( [ createAnomaly( "unchecked-content", null ) ] );

// Puts content into a spec's development version, started first when there is none: from its most advanced version, or, for a
// spec that has none, from nothing. `content` is the version, or a function of what the development version holds now, read
// after it exists, so that what an upload keeps is what the version holds when the write is made, not what it held before
// another edit landed. It is made from the rows the write itself reads (`replaceContent`): read once beforehand as well,
// CL011's 39,012 rows were read and decoded twice per upload (plan 9b, Task 4b). The content goes in blocked (`UNCHECKED`),
// a version started from nothing as well, and the check that follows refuses a version that went under review meanwhile: the
// approver reviews what was submitted.
const intoDevelopment = async ( db, store, spec, kind, content, author, recorded ) => {
    const build = typeof content === "function" ? content : () => content;
    const found = await developing( db, spec );
    let id;
    if ( found ) {
        id = found.id;
    } else if ( await sourceOf( db, spec ) ) {
        id = await module.exports.startDevelopment( db, store, spec );
    } else {
        id = await storeDevelopment( db, { spec: spec, kind: kind, content: { ...build( null ), version: null }, anomalies: UNCHECKED, base: null } );
    }
    if ( typeof content === "function" ) {
        await replaceContent( db, id, ( kept ) => ( { ...content( kept ), version: null } ), UNCHECKED, author, recorded );
    } else {
        await storeContent( db, id, { ...content, version: null }, UNCHECKED, author, recorded );
    }
    return { anomalies: await recheckVersion( db, store, id, { review: true } ) };
};

/**
 * The workbook route into development (design record §7.11), until the editing screens exist: a version read by the
 * importer replaces the development version's content by identity, so every item it leaves as it was keeps its number
 * and revision, and is then checked and its changelog written. A spec without a development version gets one first —
 * started from its most advanced version, or, for a spec that has none, from nothing. It makes the spec if it is new,
 * which an upload does not (`loadUpload`).
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {import( "#definitions" ).FileStore} store
 * @param {string} spec
 * @param {Object} version A module, code-list or rules version as the importer gives it; its change notes are not kept.
 * @param {{actor: string, now: Date}} options Who loads it, and when: an upload is recorded like an edit (§10.1).
 * @returns {Promise<{anomalies: import( "@health-dev-portal/spec-model/definitions" ).Anomaly[]}>} The development
 *     version's anomalies now.
 * @throws {TypeError} For no author, or a spec of another kind.
 * @throws {import( "#versions" ).UnderReviewError} When the development version is under review; nothing is written. Also when it went
 *     under review between the content and its check, whose result is then not written over what the approver reviews.
 * @public
 */
module.exports.loadIntoDevelopment = async ( db, store, spec, version, options ) => {
    const author = authorOf( options );
    const content = Object.fromEntries( Object.entries( version ).filter( ( [ field ] ) => field !== "changeNotes" ) );
    await ensureSpec( db, spec, content.kind );
    return intoDevelopment( db, store, spec, content.kind, content, author, "workbook" );
};

/**
 * An upload that cannot go into the spec it names, and why: `unknown` (no such spec; an upload never makes one),
 * `kind` (a code-list file for a module spec, or the reverse), `nomenclatures` (the whole nomenclatures workbook is a
 * migration input, and a list is uploaded into its own spec) or `blocked` (the file could not be read whole). Nothing
 * was written.
 *
 * @public
 */
class UploadSpecError extends Error {

    /**
     * @param {string} reason One of `unknown`, `kind`, `nomenclatures`, `blocked`.
     * @param {string} spec The spec the upload named.
     */
    constructor( reason, spec ) {
        super( `An upload into ${ spec } is refused (${ reason }); nothing was written.` );
        this.name = "UploadSpecError";
        this.reason = reason;
        this.spec = spec;
    }
}
module.exports.UploadSpecError = UploadSpecError;

// A column the file adds takes the places after the list's last, and a list with none yet starts where the download's
// layout puts the first list-specific column: after the key, two descriptions and two display names.
const FIRST_COLUMN = 6;

// A CSV names its list's columns by title and carries no place for them, since the download writes them all straight after
// display_en. Each takes the place of the list's column of that title, and the list's order, so that a file whose
// columns come in another order changes nothing (43 of 183 lists of 1.5.33 keep them elsewhere than the layout does); one
// the list does not have comes after its last, in the file's order. A title the file repeats matches the list's repeats,
// one each, in order.
const placedColumns = ( columns, kept, entries ) => {
    const candidates = new Map();
    ( kept ? kept.columns : [] ).forEach( ( column, index ) => {
        candidates.set( column.title, [ ...( candidates.get( column.title ) || [] ), { column: column, index: index } ] );
    } );
    const matched = [];
    const added = [];
    columns.forEach( ( column, from ) => {
        const found = ( candidates.get( column.title ) || [] ).shift();
        if ( found ) {
            matched.push( { column: found.column, index: found.index, from: from } );
        } else {
            added.push( { title: column.title, from: from } );
        }
    } );
    matched.sort( ( a, b ) => a.index - b.index );
    let last = FIRST_COLUMN - 1;
    for ( const column of kept ? kept.columns : [] ) {
        if ( Number.isInteger( column.column ) && column.column > last ) {
            last = column.column;
        }
    }
    const order = [ ...matched.map( ( one ) => ( { column: one.column, from: one.from } ) ),
        ...added.map( ( one ) => ( { column: { title: one.title, column: ++last }, from: one.from } ) ) ];
    return { columns: order.map( ( one ) => one.column ), entries: entries.map( ( entry ) => ( { ...entry, values: order.map( ( one ) => entry.values[ one.from ] ) } ) ) };
};

// What the file says of a code list, and for every list-level field it does not carry, what the development version says
// (plan 9b): a CSV has no status, flags, remark, notes or Bulgarian name, a one-sheet workbook has notes and the sheet's
// title but none of the first four, and neither has an English name. Cleared instead, a round trip of a downloaded list
// would change every list's status. A list with nothing yet to keep has them unset.
const mergedList = ( uploaded, kept ) => {
    const carried = Object.fromEntries( Object.entries( uploaded ).filter( ( [ , value ] ) => value !== undefined ) );
    const own = kept || {};
    const orNull = ( value ) => value === undefined ? null : value;
    const list = { ...own, ...carried, status: orNull( own.status ), dynamic: orNull( own.dynamic ), visibility: orNull( own.visibility ), remark: orNull( own.remark ),
        name: { bg: carried.name && carried.name.bg !== undefined ? carried.name.bg : ( own.name ? own.name.bg : null ), en: own.name ? own.name.en : null },
        notes: carried.notes === undefined ? ( own.notes || [] ) : carried.notes };
    if ( uploaded.columns.every( ( column ) => !Number.isInteger( column.column ) ) ) {
        Object.assign( list, placedColumns( uploaded.columns, kept, uploaded.entries ) );
    }
    return list;
};

// The content an upload makes of what the development version holds (`kept`, or null when there is none).
const uploadedContent = ( spec, version, kept ) => {
    const content = Object.fromEntries( Object.entries( version ).filter( ( [ field ] ) => field !== "changeNotes" ) );
    content.spec = spec;
    if ( content.kind === SPEC_KIND.CODE_LIST ) {
        content.list = mergedList( content.list, kept ? kept.list : null );
    }
    return { ...content, version: null };
};

// Refused before anything is read or written: the spec must exist and be of the file's kind, and the file must have been
// read whole. Checked in this order, so the most useful reason is the one given.
const checkSpec = async ( db, spec, read ) => {
    if ( !read || !read.version || typeof read.version.kind !== "string" ) {
        throw new TypeError( "An upload is the result of readUpload: { version, anomalies, readBlocking }." );
    }
    const row = await db.get( "SELECT kind FROM specs WHERE id = ?", [ spec ] );
    if ( !row ) {
        throw new UploadSpecError( "unknown", spec );
    }
    if ( row.kind === SPEC_KIND.NOMENCLATURES || read.version.kind === SPEC_KIND.NOMENCLATURES ) {
        throw new UploadSpecError( "nomenclatures", spec );
    }
    if ( row.kind !== read.version.kind ) {
        throw new UploadSpecError( "kind", spec );
    }
    if ( read.readBlocking ) {
        throw new UploadSpecError( "blocked", spec );
    }
    return row.kind;
};

const NO_TARGETS = Object.freeze( { codeLists: [], rules: null, catalogue: null } );

// One anomaly the read and the check both report is one finding.
const distinct = ( anomalies ) => {
    const seen = new Set();
    return anomalies.filter( ( anomaly ) => {
        const key = JSON.stringify( [ anomaly.type, anomaly.level, anomaly.sheet, anomaly.row, anomaly.column, anomaly.details ] );
        if ( seen.has( key ) ) {
            return false;
        }
        seen.add( key );
        return true;
    } );
};

/**
 * What an upload would change, written nowhere: its content, made as `loadUpload` makes it, compared with the spec's
 * development version, or, when it has none, with the version one would be started from, and checked as an edit is.
 * It refuses as `loadUpload` does, but not for a version under review, which a reader may still look at.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {import( "#definitions" ).FileStore} store Where the blueprint catalogue is.
 * @param {string} spec
 * @param {{version: Object, anomalies: Array, readBlocking: boolean}} read What `readUpload` gave.
 * @returns {Promise<{changes: {added: number, changed: number, removed: number}, anomalies: import( "@health-dev-portal/spec-model/definitions" ).Anomaly[]}>}
 *     `changes` counts items (a message, element, entry, column, rule) added, removed, or changed in any field or place;
 *     the anomalies are the read's and the check's together, each once.
 * @throws {UploadSpecError} For an unknown spec, a spec of another kind, the nomenclatures, or a file that could not be read.
 * @public
 */
module.exports.checkUpload = async ( db, store, spec, read ) => {
    const kind = await checkSpec( db, spec, read );
    const base = ( await developing( db, spec ) ) || await sourceOf( db, spec );
    const kept = base ? await readContent( db, base.id ) : null;
    const checked = checkContent( kind, uploadedContent( spec, read.version, kept ), base ? await loadTargets( db, store, base.id ) : NO_TARGETS );
    const items = new Map();
    for ( const difference of compareContents( kind, kept, checked.content ) ) {
        const item = difference.key.slice( 0, difference.key.lastIndexOf( "|" ) );
        // An item added or removed is that, whatever else is said of it.
        items.set( item, difference.aspect === "added" || difference.aspect === "removed" ? difference.aspect : items.get( item ) || "changed" );
    }
    const count = ( what ) => [ ...items.values() ].filter( ( one ) => one === what ).length;
    return { changes: { added: count( "added" ), changed: count( "changed" ), removed: count( "removed" ) }, anomalies: distinct( [ ...read.anomalies, ...checked.anomalies ] ) };
};

/**
 * Loads an uploaded file into its spec's development version (design record §7.11; plan 9b), after `checkUpload` has shown
 * what it changes. The spec must exist and be of the file's kind: an upload makes no spec. A code list keeps from the
 * development version every list-level field the file does not carry. The edit log row is `{ upload: file }`, which
 * `lastUpload` reads back. The read's own anomalies are not stored: the version's are the check's, as after any edit. Until the
 * check is written, the version holds one blocking `unchecked-content` anomaly in their place, so that it cannot be submitted
 * with content nothing has checked (plan 9b's final review, I1).
 *
 * A module's workbook does not name its spec, so one can be loaded into any module spec; that is accepted (all ten public
 * workbooks were measured in Task 3), and the studio shows what it would change first.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {import( "#definitions" ).FileStore} store
 * @param {string} spec
 * @param {{version: Object, anomalies: Array, readBlocking: boolean}} read What `readUpload` gave.
 * @param {{actor: string, now: Date, file: {name: string, size: number, sha256: string}}} options Who loads it, when, and the file.
 * @returns {Promise<{anomalies: import( "@health-dev-portal/spec-model/definitions" ).Anomaly[]}>} The development version's
 *     anomalies now.
 * @throws {UploadSpecError} For an unknown spec, a spec of another kind, the nomenclatures, or a file that could not be read; nothing is written.
 * @throws {TypeError} For no author, or no file.
 * @throws {import( "#versions" ).UnderReviewError} When the development version is under review; nothing is written. Also when it went
 *     under review between the content and its check, as `loadIntoDevelopment` says.
 * @public
 */
module.exports.loadUpload = async ( db, store, spec, read, options ) => {
    const author = authorOf( options );
    const file = options.file;
    if ( !file || typeof file.name !== "string" || !Number.isInteger( file.size ) || typeof file.sha256 !== "string" ) {
        throw new TypeError( "An upload is recorded with its file: { name, size, sha256 }." );
    }
    const kind = await checkSpec( db, spec, read );
    return intoDevelopment( db, store, spec, kind, ( kept ) => uploadedContent( spec, read.version, kept ), author,
        { upload: { name: file.name, size: file.size, sha256: file.sha256 } } );
};

// An edit log row is an upload when it is a workbook as the first route recorded it, or a file by name (plan 9b). An edit is
// a JSON array and a correction `{ "changelog": ... }`, so neither matches. Told apart here, by the text JSON.stringify wrote,
// since the SQL subset has neither LIKE nor a JSON function that both databases share (design record §3.2).
const isUpload = ( row ) => row.edits === "\"workbook\"" || row.edits.startsWith( "{\"upload\":" );

const uploadOf = ( row ) => {
    const edits = JSON.parse( row.edits );
    return { actor: row.actor, at: row.at, file: edits === "workbook" ? null : edits.upload };
};

/**
 * Who last uploaded a workbook into a version, and when. A row written before uploads were named by file gives `file:
 * null`.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {string} versionId
 * @returns {Promise<{actor: string, at: string, file: {name: string, size: number, sha256: string}|null}|null>} `null` when
 *     nothing was uploaded into it.
 * @public
 */
module.exports.lastUpload = async ( db, versionId ) => {
    const rows = await db.all( "SELECT actor, at, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no DESC", [ versionId ] );
    const row = rows.find( isUpload );
    return row ? uploadOf( row ) : null;
};

/**
 * Every development version, by spec, with what the studio's development screen shows of it: its kind and base, the
 * release it is in, its anomalies counted by level, and its last upload. One read per table, however many versions there
 * are.
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @returns {Promise<Array<{version: string, spec: string, kind: string, base: string|null, baseNumber: string|null, release: {id: string, status: string}|null,
 *     anomalies: {blocking: number, warning: number}, lastUpload: {actor: string, at: string, file: Object|null}|null}>>}
 * @public
 */
module.exports.listDevelopment = async ( db ) => {
    const rows = await db.all( `SELECT v.id, v.spec_id, s.kind, v.base_id, b.number AS base_number, r.id AS release_id, r.status AS release_status FROM versions v JOIN specs s ON s.id = v.spec_id
        LEFT JOIN versions b ON b.id = v.base_id LEFT JOIN releases r ON r.id = v.release_id WHERE v.stage = ?`, [ STAGE.DEVELOPMENT ] );
    const counts = new Map();
    for ( const row of await db.all( `SELECT a.version_id, a.level, COUNT( * ) AS n FROM anomalies a JOIN versions v ON v.id = a.version_id WHERE v.stage = ?
        GROUP BY a.version_id, a.level`, [ STAGE.DEVELOPMENT ] ) ) {
        counts.set( `${ row.version_id }|${ row.level }`, Number( row.n ) );
    }
    const uploads = new Map();
    for ( const row of await db.all( "SELECT e.version_id, e.edit_no, e.actor, e.at, e.edits FROM edit_log e JOIN versions v ON v.id = e.version_id WHERE v.stage = ?", [ STAGE.DEVELOPMENT ] ) ) {
        if ( !isUpload( row ) ) {
            continue;
        }
        const kept = uploads.get( row.version_id );
        if ( !kept || kept.edit_no < row.edit_no ) {
            uploads.set( row.version_id, row );
        }
    }
    // Sorted here, never by SQL: the two databases order text differently (design record §3.2).
    return rows.sort( ( a, b ) => a.spec_id < b.spec_id ? -1 : a.spec_id > b.spec_id ? 1 : 0 ).map( ( row ) => ( { version: row.id, spec: row.spec_id, kind: row.kind, base: row.base_id, baseNumber: row.base_number,
        release: row.release_id === null ? null : { id: row.release_id, status: row.release_status },
        anomalies: { blocking: counts.get( `${ row.id }|${ ANOMALY_LEVEL.BLOCKING }` ) || 0, warning: counts.get( `${ row.id }|${ ANOMALY_LEVEL.WARNING }` ) || 0 },
        lastUpload: uploads.has( row.id ) ? uploadOf( uploads.get( row.id ) ) : null } ) );
};
