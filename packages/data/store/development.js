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

const { ANOMALY_LEVEL, STAGE } = require( "@health-dev-portal/spec-model/kinds" );
const { ConstraintError } = require( "#database" );
const { authorOf, recheckVersion } = require( "#editing" );
const { readContent } = require( "#targets" );
const { ensureSpec, findVersion, loadAnomalies, storeContent, storeVersion } = require( "#versions" );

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

/**
 * The workbook route into development (design record §7.11), until the editing screens exist: a version read by the
 * importer replaces the development version's content by identity, so every item it leaves as it was keeps its number
 * and revision, and is then checked and its changelog written. A spec without a development version gets one first —
 * started from its most advanced version, or, for a spec that has none, from nothing.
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
 * @throws {import( "#versions" ).UnderReviewError} When the development version is under review; nothing is written.
 * @public
 */
module.exports.loadIntoDevelopment = async ( db, store, spec, version, options ) => {
    const author = authorOf( options );
    const content = Object.fromEntries( Object.entries( version ).filter( ( [ field ] ) => field !== "changeNotes" ) );
    await ensureSpec( db, spec, content.kind );
    const found = await developing( db, spec );
    let id;
    if ( found ) {
        id = found.id;
    } else if ( await sourceOf( db, spec ) ) {
        id = await module.exports.startDevelopment( db, store, spec );
    } else {
        id = await storeDevelopment( db, { spec: spec, kind: content.kind, content: { ...content, version: null }, base: null } );
    }
    await storeContent( db, id, { ...content, version: null }, [], author );
    return { anomalies: await recheckVersion( db, store, id ) };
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
 * @returns {Promise<Array<{version: string, spec: string, kind: string, base: string|null, release: {id: string, status: string}|null,
 *     anomalies: {blocking: number, warning: number}, lastUpload: {actor: string, at: string, file: Object|null}|null}>>}
 * @public
 */
module.exports.listDevelopment = async ( db ) => {
    const rows = await db.all( `SELECT v.id, v.spec_id, s.kind, v.base_id, r.id AS release_id, r.status AS release_status FROM versions v JOIN specs s ON s.id = v.spec_id
        LEFT JOIN releases r ON r.id = v.release_id WHERE v.stage = ?`, [ STAGE.DEVELOPMENT ] );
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
    return rows.sort( ( a, b ) => a.spec_id < b.spec_id ? -1 : a.spec_id > b.spec_id ? 1 : 0 ).map( ( row ) => ( { version: row.id, spec: row.spec_id, kind: row.kind, base: row.base_id,
        release: row.release_id === null ? null : { id: row.release_id, status: row.release_status },
        anomalies: { blocking: counts.get( `${ row.id }|${ ANOMALY_LEVEL.BLOCKING }` ) || 0, warning: counts.get( `${ row.id }|${ ANOMALY_LEVEL.WARNING }` ) || 0 },
        lastUpload: uploads.has( row.id ) ? uploadOf( uploads.get( row.id ) ) : null } ) );
};
