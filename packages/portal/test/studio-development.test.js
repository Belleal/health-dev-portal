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

/*
 * The Development screen and the changelog's save (plan 9b, Task 7), against a real server on a copy of the seed: who
 * sees which development version, what a version shows of its anomalies and changelog, and a save that writes every
 * correction or none, records who made it, and is refused as stale when an entry changed since it was read, with the
 * entry as it is now. Two lists are uploaded through the Upload route, as an editor does, so the changelog is the
 * portal's own; the corrections go through `/app/changelog-save`, as the screen sends them.
 */

/* global document -- the function handed to `waitForFunction` runs in the browser. */

const { after, before, describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
// First: it sets the environment ti-engine reads as it loads.
const { IN_CI, SEED, SEEDED, seedContent, startPortal } = require( "./support/server" );
const { grant, signIn } = require( "./support/staff" );
const { openDatabase } = require( "@health-dev-portal/data/database" );
const { loadEntries } = require( "@health-dev-portal/data/changelog" );
const { submissionRefusals, submitRelease } = require( "@health-dev-portal/data/releases" );
const { EVERY_SPEC, ROLE } = require( "@health-dev-portal/data/staff" );
const { findVersion } = require( "@health-dev-portal/data/versions" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );

// A list as the seed published it, with its last description changed to `text` and one entry added: what an editor uploads.
const changedList = async ( spec, text ) => {
    const content = structuredClone( await seedContent( spec, SEED.nomenclatures ) );
    const entries = content.list.entries;
    entries[ entries.length - 1 ].description.bg = text;
    entries.push( { ...structuredClone( entries[ entries.length - 1 ] ), key: "9999", description: { bg: "Синтетичен запис за тестовете", en: "A synthetic entry for the tests" } } );
    return content;
};

// How many entries of CL010 (551 in the seed) an upload changes for the paging tests: more than the screen's page of a hundred, and one
// detected change each.
const MANY = 130;

// A list as the seed published it, with the Bulgarian description of its first `count` entries changed: a long changelog, as a register
// update makes one.
const manyChanged = async ( spec, count ) => {
    const content = structuredClone( await seedContent( spec, SEED.nomenclatures ) );
    content.list.entries.slice( 0, count ).forEach( ( entry, index ) => {
        entry.description.bg = `Синтетично описание ${ index } за тестовете на страниците`;
    } );
    return content;
};

describe( "The Development screen and the changelog's save", { skip: !SEEDED && "build the seed first: npm run fixtures:fetch, then npm test --workspace packages/portal" }, () => {

    let portal;
    const sessions = new Map();
    before( async () => {
        portal = await startPortal();
        const everyone = [ "editor", "editor-cl009", "reader", "approver", "nobody", "admin" ];
        for ( const username of everyone ) {
            await signIn( portal.url, username );
        }
        await grant( portal.database, "editor", [ { role: ROLE.EDITOR, spec: EVERY_SPEC } ] );
        await grant( portal.database, "editor-cl009", [ { role: ROLE.EDITOR, spec: "CL009" } ] );
        await grant( portal.database, "reader", [ { role: ROLE.READER, spec: EVERY_SPEC } ] );
        await grant( portal.database, "approver", [ { role: ROLE.APPROVER, spec: EVERY_SPEC } ] );
        await grant( portal.database, "admin", [ { role: ROLE.ADMIN, spec: EVERY_SPEC } ] );
        for ( const username of everyone ) {
            sessions.set( username, await signIn( portal.url, username ) );
        }
        for ( const spec of [ "CL009", "CL008" ] ) {
            await load( spec, await changedList( spec, "Синтетично променено описание за тестовете" ) );
        }
    } );
    after( async () => {
        if ( portal ) {
            await portal.stop();
        }
    } );

    const withDatabase = async ( work ) => {
        const db = await openDatabase( `sqlite:${ portal.database }` );
        try {
            return await work( db );
        } finally {
            await db.close();
        }
    };
    // A list loaded into its development version through the Upload route, as the editor does.
    const load = async ( spec, content ) => {
        const response = await fetch( `${ portal.url }/app/upload/${ spec }?step=load`, { method: "POST", redirect: "manual",
            headers: { accept: "application/json", "content-type": "application/octet-stream", "x-upload-name": encodeURIComponent( `${ spec }.csv` ),
                cookie: sessions.get( "editor" ).cookie, "x-xsrf-token": sessions.get( "editor" ).token, origin: portal.url },
            body: Buffer.from( codeListCsv( content ) ) } );
        assert.equal( response.status, 200, `${ spec } loaded: ${ await response.clone().text() }` );
    };
    const view = ( name, session ) => fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: { accept: "application/json", cookie: session.cookie } } );
    const dataOf = async ( response, message ) => {
        assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        const body = await response.json();
        assert.equal( body.isSuccessful, true, message );
        return body.data;
    };
    const versionOf = ( spec, username = "editor", offset = undefined ) => view( `development-version?spec=${ spec }${ offset === undefined ? "" : `&offset=${ offset }` }`,
        sessions.get( username ) ).then( ( response ) => dataOf( response, `${ spec } as ${ username }` ) );
    const save = ( username, body ) => fetch( `${ portal.url }/app/changelog-save`, { method: "POST", redirect: "manual",
        headers: { accept: "application/json", "content-type": "application/json", cookie: sessions.get( username ).cookie, "x-xsrf-token": sessions.get( username ).token, origin: portal.url },
        body: JSON.stringify( body ) } );
    // A refusal as the screen reads it: its status, and the reason as a label key, with whatever data it carries. Its caching is the
    // framework's own error path (`private, no-cache`), as for any other refusal, so it is not asserted here.
    const refusalOf = async ( response, status, details, message ) => {
        assert.equal( response.status, status, `${ message }: ${ await response.clone().text() }` );
        const body = await response.json();
        assert.equal( body.isSuccessful, false, message );
        if ( details !== undefined ) {
            assert.equal( body.exception.data && body.exception.data.details, details, message );
        }
        return body.exception.data || {};
    };
    const versionId = ( spec ) => withDatabase( async ( db ) => ( await findVersion( db, spec, { stage: "development" } ) ).id );
    // Everything a save could write: the entries as stored, and the version's edit log.
    const snapshot = ( spec ) => withDatabase( async ( db ) => {
        const id = ( await findVersion( db, spec, { stage: "development" } ) ).id;
        return JSON.stringify( [ await loadEntries( db, id ), await db.all( "SELECT edit_no, actor, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no", [ id ] ) ] );
    } );

    it( "an editor sees their specs' development versions, a limited one only theirs, a reader all", async () => {
        const specsOf = async ( username ) => ( await dataOf( await view( "development", sessions.get( username ) ), username ) ).versions.map( ( one ) => one.spec );
        // The seed holds a development version of the business rules already; the two lists are loaded in `before`.
        assert.deepEqual( await specsOf( "editor" ), [ "CL008", "CL009", "rules" ] );
        assert.deepEqual( await specsOf( "editor-cl009" ), [ "CL009" ] );
        assert.deepEqual( await specsOf( "reader" ), [ "CL008", "CL009", "rules" ] );
        assert.deepEqual( await specsOf( "approver" ), [ "CL008", "CL009", "rules" ] );
        // A studio admin with no other role sees none: the roles refuse the screen, and a person with no role is refused alike.
        for ( const username of [ "admin", "nobody" ] ) {
            assert.equal( ( await view( "development", sessions.get( username ) ) ).status, 403, username );
        }
        const one = ( await dataOf( await view( "development", sessions.get( "editor" ) ), "editor" ) ).versions.find( ( version ) => version.spec === "CL009" );
        assert.equal( one.version, await versionId( "CL009" ) );
        assert.equal( one.kind, "code-list" );
        assert.equal( typeof one.base, "string", "its base: the number of the version it started from" );
        assert.equal( one.release, null );
        assert.deepEqual( Object.keys( one.anomalies ).sort(), [ "blocking", "warning" ] );
        // Who uploaded it, as their name; when, in Sofia time; and the file.
        assert.equal( one.lastUpload.by, "Test Editor" );
        assert.equal( one.lastUpload.file, "CL009.csv" );
        assert.match( one.lastUpload.atText, /\d/ );
        assert.equal( typeof one.name, "string" );
    } );

    it( "a version shows its changelog entries with their revisions, and the anomalies, conflicts and whether it can be submitted", async () => {
        const data = await versionOf( "CL009" );
        assert.equal( data.spec, "CL009" );
        assert.equal( data.version, await versionId( "CL009" ) );
        assert.ok( data.entries.length >= 2, "one changed and one added entry, at least" );
        for ( const entry of data.entries ) {
            assert.ok( Number.isInteger( entry.revision ), entry.id );
            for ( const field of [ "id", "category", "origin", "target", "before", "after", "textBg", "textEn", "dropped", "flagged", "missing" ] ) {
                assert.ok( field in entry, `${ entry.id } has ${ field }` );
            }
        }
        assert.ok( data.categories.includes( "breaking" ) );
        assert.ok( Array.isArray( data.anomalies ) );
        assert.equal( data.conflicts, 0 );
        assert.equal( data.editable, true, "an editor of the spec, and not under review" );
        // A reader reads it all and edits none of it.
        const read = await versionOf( "CL009", "reader" );
        assert.equal( read.editable, false );
        assert.equal( read.entries.length, data.entries.length );
        // A limited editor reads their own spec's, and is refused another's.
        assert.equal( ( await versionOf( "CL009", "editor-cl009" ) ).editable, true );
        await refusalOf( await view( "development-version?spec=CL008", sessions.get( "editor-cl009" ) ), 403, undefined, "another's spec" );
        await refusalOf( await view( "development-version?spec=NO-SUCH", sessions.get( "editor" ) ), 404, "studio.refused.no-version", "no such development version" );
        await refusalOf( await view( "development-version", sessions.get( "editor" ) ), 422, "studio.refused.unknown-spec", "no spec" );
        assert.equal( ( await view( "development-version?spec=CL009", sessions.get( "nobody" ) ) ).status, 403 );
    } );

    it( "the changelog saves in one batch and records who saved it", async () => {
        const { entries } = await versionOf( "CL009" );
        const [ first, second ] = entries;
        const before = await snapshot( "CL009" );
        const logOf = async () => withDatabase( async ( db ) => db.all( "SELECT edit_no, actor, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no", [ await versionId( "CL009" ) ] ) );
        const logged = ( await logOf() ).map( ( row ) => row.edit_no );
        const response = await save( "editor", { version: await versionId( "CL009" ), corrections: [
            { entry: first.id, revision: first.revision, textEn: "Corrected in English", textBg: "Поправено на български" },
            { entry: second.id, revision: second.revision, category: "breaking" }
        ] } );
        assert.equal( response.status, 200, await response.clone().text() );
        assert.equal( response.headers.get( "cache-control" ), "no-store" );
        const after = await versionOf( "CL009" );
        const now = new Map( after.entries.map( ( entry ) => [ entry.id, entry ] ) );
        assert.equal( now.get( first.id ).textEn, "Corrected in English" );
        assert.equal( now.get( first.id ).textBg, "Поправено на български" );
        assert.equal( now.get( second.id ).category, "breaking" );
        assert.equal( now.get( first.id ).revision, first.revision + 1 );
        assert.equal( now.get( second.id ).revision, second.revision + 1 );
        // One batch: exactly one new edit-log row, by the person's key, holding both corrections, and none of the other entries touched. The
        // newest row alone, and a snapshot that grew, let a second row pass unseen (CodeRabbit on PR 11).
        const added = ( await logOf() ).filter( ( row ) => !logged.includes( row.edit_no ) );
        assert.equal( added.length, 1, "one edit-log row" );
        assert.equal( added[ 0 ].actor, "local:editor" );
        assert.deepEqual( JSON.parse( added[ 0 ].edits ).changelog.map( ( one ) => one.entry ).sort(), [ first.id, second.id ].sort() );
        assert.equal( ( await snapshot( "CL009" ) ).length > before.length, true );
        for ( const entry of entries.slice( 2 ) ) {
            assert.equal( now.get( entry.id ).revision, entry.revision, "an entry the save did not name is as it was" );
        }
    } );

    it( "a save against an entry that changed since it was read is refused with stale, and the newer entry is returned", async () => {
        const { entries } = await versionOf( "CL009" );
        const [ first, second ] = entries;
        const version = await versionId( "CL009" );
        // Someone else saves the first entry first.
        assert.equal( ( await save( "editor-cl009", { version: version, corrections: [ { entry: first.id, revision: first.revision, textEn: "Someone else's wording" } ] } ) ).status, 200 );
        const before = await snapshot( "CL009" );
        const data = await refusalOf( await save( "editor", { version: version, corrections: [
            { entry: second.id, revision: second.revision, textEn: "My wording of the second" },
            { entry: first.id, revision: first.revision, textEn: "My wording of the first" }
        ] } ), 409, "studio.refused.stale", "stale" );
        assert.equal( data.entry.id, first.id, "the entry that changed, as it is now" );
        assert.equal( data.entry.revision, first.revision + 1 );
        assert.equal( data.entry.textEn, "Someone else's wording" );
        assert.equal( await snapshot( "CL009" ), before, "nothing of the save is written, not even the entry that was current" );
    } );

    it( "an upload that lands between a correction's read and its save makes that save stale", async () => {
        const read = await versionOf( "CL008" );
        const target = read.entries.find( ( entry ) => entry.origin === "detected" && entry.category !== undefined );
        assert.ok( target, "a detected entry to correct" );
        // Another editor loads a file that changes the difference this entry describes, as the screen was open.
        await load( "CL008", await changedList( "CL008", "Друго синтетично описание, качено междувременно" ) );
        const before = await snapshot( "CL008" );
        const data = await refusalOf( await save( "editor", { version: read.version, corrections: [ { entry: target.id, revision: target.revision, textEn: "A correction made on the old read" } ] } ),
            409, "studio.refused.stale", "the upload landed between read and save" );
        // The refresh either changed the entry (a newer revision) or removed it, and the answer says which.
        if ( data.gone === true ) {
            assert.equal( data.entry, target.id );
        } else {
            assert.equal( data.entry.id, target.id );
            assert.ok( data.entry.revision > target.revision );
        }
        assert.equal( await snapshot( "CL008" ), before, "nothing of the save is written" );
    } );

    it( "an entry a refresh deleted is answered as gone, by its ID", async () => {
        const { entries } = await versionOf( "CL008" );
        const entry = entries[ 0 ];
        // Removed as an upload that reverts its difference removes it; the screen's copy of it is the one that is stale.
        await withDatabase( ( db ) => db.run( "DELETE FROM changelog_entries WHERE id = ?", [ entry.id ] ) );
        const data = await refusalOf( await save( "editor", { version: await versionId( "CL008" ), corrections: [ { entry: entry.id, revision: entry.revision, textEn: "Too late" } ] } ),
            409, "studio.refused.stale", "gone" );
        assert.deepEqual( data.entry, entry.id );
        assert.equal( data.gone, true );
    } );

    it( "a correction on another's spec is refused", async () => {
        const read = await versionOf( "CL008" );
        const entry = read.entries[ 0 ];
        const before = await snapshot( "CL008" );
        const refused = await save( "editor-cl009", { version: read.version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: "Not mine to correct" } ] } );
        assert.equal( refused.status, 403 );
        for ( const username of [ "reader", "approver", "admin", "nobody" ] ) {
            assert.equal( ( await save( username, { version: read.version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: "No role to correct" } ] } ) ).status, 403, username );
        }
        assert.equal( await snapshot( "CL008" ), before, "nothing written" );
    } );

    it( "a missing translation is marked, and a dropped entry stays visible, marked dropped", async () => {
        const version = await versionId( "CL009" );
        const read = await versionOf( "CL009" );
        const target = read.entries[ 0 ];
        assert.equal( ( await save( "editor", { version: version, corrections: [
            { add: { category: "non-breaking", textBg: "Добавено само на български", textEn: null } },
            { entry: target.id, revision: target.revision, dropped: true }
        ] } ) ).status, 200 );
        const after = await versionOf( "CL009" );
        const added = after.entries.find( ( entry ) => entry.textBg === "Добавено само на български" );
        assert.deepEqual( added.missing, [ "en" ] );
        assert.equal( added.origin, "editor" );
        const dropped = after.entries.find( ( entry ) => entry.id === target.id );
        assert.ok( dropped, "a dropped entry is still listed" );
        assert.equal( dropped.dropped, true );
        assert.equal( after.entries.length, read.entries.length + 1 );
        // One that is whole is marked as missing nothing.
        assert.deepEqual( after.entries.find( ( entry ) => entry.textBg && entry.textEn ).missing, [] );
    } );

    it( "a body that is not the documented shape is refused with a label, never reaches the data layer", async () => {
        const version = await versionId( "CL009" );
        const entry = ( await versionOf( "CL009" ) ).entries[ 0 ];
        const before = await snapshot( "CL009" );
        const good = { entry: entry.id, revision: entry.revision, textEn: "A wording" };
        const malformed = [
            [ "an empty body", {} ],
            [ "no version", { corrections: [ good ] } ],
            [ "a version that is a number", { version: 3, corrections: [ good ] } ],
            [ "corrections that are none", { version: version, corrections: "all" } ],
            [ "no corrections", { version: version, corrections: [] } ],
            [ "a correction that is a string", { version: version, corrections: [ "textEn" ] } ],
            [ "a correction that is null", { version: version, corrections: [ null ] } ],
            [ "an entry with no revision", { version: version, corrections: [ { entry: entry.id, textEn: "x" } ] } ],
            [ "a revision that is text", { version: version, corrections: [ { entry: entry.id, revision: "1", textEn: "x" } ] } ],
            [ "a revision that is fractional", { version: version, corrections: [ { entry: entry.id, revision: 1.5, textEn: "x" } ] } ],
            [ "an entry that is a number", { version: version, corrections: [ { entry: 7, revision: 1, textEn: "x" } ] } ],
            [ "a category that is none", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, category: "huge" } ] } ],
            [ "a text that is a number", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: 7 } ] } ],
            [ "dropped that is text", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, dropped: "yes" } ] } ],
            [ "a correction that changes nothing", { version: version, corrections: [ { entry: entry.id, revision: entry.revision } ] } ],
            [ "a field it does not know", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: "x", position: 1 } ] } ],
            [ "an entry corrected twice", { version: version, corrections: [ good, { ...good, textBg: "y" } ] } ],
            [ "an entry added with no category", { version: version, corrections: [ { add: { textBg: "x", textEn: "y" } } ] } ],
            [ "an entry added with a category that is none", { version: version, corrections: [ { add: { category: "huge", textBg: "x", textEn: "y" } } ] } ],
            [ "an entry added that is not an object", { version: version, corrections: [ { add: "x" } ] } ],
            [ "a revision out of range for PostgreSQL's int4", { version: version, corrections: [ { entry: entry.id, revision: 3000000000, textEn: "x" } ] } ],
            [ "a revision that is huge", { version: version, corrections: [ { entry: entry.id, revision: 1e300, textEn: "x" } ] } ],
            [ "a revision that is zero", { version: version, corrections: [ { entry: entry.id, revision: 0, textEn: "x" } ] } ],
            [ "a revision that is negative", { version: version, corrections: [ { entry: entry.id, revision: -1, textEn: "x" } ] } ],
            // PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021): a crafted body with one is refused here, not met there as a 500.
            [ "a NUL in the Bulgarian text", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, textBg: "a\u0000b" } ] } ],
            [ "a NUL in the English text", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: "\u0000" } ] } ],
            [ "a NUL in an entry's ID", { version: version, corrections: [ { entry: "a\u0000b", revision: 1, textEn: "x" } ] } ],
            [ "a NUL in an added text", { version: version, corrections: [ { add: { category: "breaking", textBg: "a\u0000b", textEn: "y" } } ] } ],
            [ "a NUL in an added target", { version: version, corrections: [ { add: { category: "breaking", textBg: "x", textEn: "y", target: "a\u0000b" } } ] } ],
            [ "a NUL in an added identity", { version: version, corrections: [ { add: { category: "breaking", textBg: "x", textEn: "y", identity: "a\u0000b" } } ] } ],
            [ "an addition beside an entry", { version: version, corrections: [ { ...good, add: { category: "breaking", textBg: "x", textEn: "y" } } ] } ]
        ];
        for ( const [ name, body ] of malformed ) {
            const response = await save( "editor", body );
            assert.equal( response.status, 422, `${ name }: ${ await response.clone().text() }` );
            const refused = await refusalOf( response, 422, undefined, name );
            assert.match( refused.details, /^studio\.refused\./, name );
        }
        assert.equal( await snapshot( "CL009" ), before, "nothing written" );
        // The data layer's own refusals that an editor can meet are still mapped: an entry of another version.
        const elsewhere = ( await versionOf( "CL008" ) ).entries[ 0 ];
        await refusalOf( await save( "editor", { version: version, corrections: [ { entry: elsewhere.id, revision: elsewhere.revision, textEn: "x" } ] } ), 422, "studio.refused.entry-elsewhere", "another version's entry" );
    } );

    it( "a version says whether it can be submitted, and why not, by the data layer's own check", async () => {
        const id = await versionId( "CL008" );
        const blockersOf = async () => ( await versionOf( "CL008" ) ).blockers;
        const first = await versionOf( "CL008" );
        assert.deepEqual( [ first.canSubmit, first.blockers, first.conflicts ], [ true, [], 0 ] );
        await withDatabase( ( db ) => db.run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9001, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )", [ id ] ) );
        const blocked = await versionOf( "CL008" );
        assert.deepEqual( [ blocked.canSubmit, blocked.blockers ], [ false, [ "blocking" ] ] );
        assert.ok( blocked.anomalies.some( ( anomaly ) => anomaly.level === "blocking" && anomaly.message === "A synthetic blocking anomaly" ) );
        await withDatabase( ( db ) => db.run( "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( 'synthetic-conflict', ?, 'synthetic', ? )", [ id, new Date().toISOString() ] ) );
        const conflicted = await versionOf( "CL008" );
        assert.deepEqual( [ conflicted.canSubmit, conflicted.conflicts, await blockersOf() ], [ false, 1, [ "blocking", "conflict" ] ] );
        // The same rules, as the submission itself applies them.
        await withDatabase( async ( db ) => {
            assert.deepEqual( ( await submissionRefusals( db, id ) ).map( ( reason ) => reason.rule ), [ "blocking", "conflict" ] );
            await assert.rejects( submitRelease( db, { versions: [ id ], summary: { bg: null, en: null }, actor: "local:editor", now: new Date() } ), { name: "SubmissionRefusedError" } );
        } );
    } );

    // A returned release goes back through submitRound, which has no `released` rule: the screen asks the release, not the submission.
    it( "a version in a returned release says whether it can go back, by the check a round applies", async () => {
        const id = await versionId( "CL008" );
        await withDatabase( async ( db ) => {
            await db.run( "DELETE FROM anomalies WHERE version_id = ?", [ id ] );
            await db.run( "DELETE FROM conflicts WHERE version_id = ?", [ id ] );
            const release = await submitRelease( db, { versions: [ id ], summary: { bg: null, en: null }, actor: "local:editor", now: new Date() } );
            await db.run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release ] );
        } );
        const returned = await versionOf( "CL008" );
        assert.deepEqual( [ returned.release.status, returned.editable, returned.canSubmit, returned.blockers ], [ "returned", true, true, [] ], "a returned release can go back" );
        await withDatabase( ( db ) => db.run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9002, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )", [ id ] ) );
        const blocked = await versionOf( "CL008" );
        assert.deepEqual( [ blocked.canSubmit, blocked.blockers ], [ false, [ "blocking" ] ] );
        await withDatabase( ( db ) => db.run( "DELETE FROM anomalies WHERE version_id = ?", [ id ] ) );
        // Under review the release is open, and nothing goes back.
        const release = returned.release.id;
        await withDatabase( ( db ) => db.run( "UPDATE releases SET status = 'review' WHERE id = ?", [ release ] ) );
        const reviewing = await versionOf( "CL008" );
        assert.deepEqual( [ reviewing.canSubmit, reviewing.editable ], [ false, false ] );
        await withDatabase( ( db ) => db.run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release ] ) );
    } );

    // The round of a returned release holds every version in it: a version says its own blockers, and the others' apart, without
    // naming a spec the person may not see.
    it( "a version in a returned release names its own blockers, and another version's apart", async () => {
        const mine = await versionId( "CL008" );
        const theirs = await versionId( "CL009" );
        const release = ( await versionOf( "CL008" ) ).release.id;
        await withDatabase( async ( db ) => {
            await db.run( "UPDATE versions SET release_id = ? WHERE id = ?", [ release, theirs ] );
            await db.run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9003, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )", [ theirs ] );
        } );
        try {
            const clean = await versionOf( "CL008" );
            const blocked = await versionOf( "CL009" );
            assert.deepEqual( [ clean.canSubmit, clean.blockers, clean.elsewhere ], [ false, [], [ "blocking" ] ], "CL008 has no anomaly of its own: the blocker is another version's" );
            assert.deepEqual( [ blocked.canSubmit, blocked.blockers, blocked.elsewhere ], [ false, [ "blocking" ], [] ], "CL009's own" );
            assert.equal( clean.anomalies.length === 0 || clean.anomalies.every( ( anomaly ) => anomaly.level !== "blocking" ), true );
            // A conflict of CL008's own, beside CL009's blocking anomaly.
            await withDatabase( ( db ) => db.run( "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( 'synthetic-two', ?, 'synthetic', ? )", [ mine, new Date().toISOString() ] ) );
            const both = await versionOf( "CL008" );
            assert.deepEqual( [ both.blockers, both.elsewhere ], [ [ "conflict" ], [ "blocking" ] ] );
            assert.deepEqual( [ ( await versionOf( "CL009" ) ).blockers, ( await versionOf( "CL009" ) ).elsewhere ], [ [ "blocking" ], [ "conflict" ] ] );
            // The limited editor of CL009 reads CL009's, and is told of CL008's only as "another version's", with no spec named.
            const limited = await versionOf( "CL009", "editor-cl009" );
            assert.deepEqual( [ limited.blockers, limited.elsewhere ], [ [ "blocking" ], [ "conflict" ] ] );
            assert.equal( JSON.stringify( limited ).includes( "CL008" ), false, "no other spec is named to a person who may not see it" );
        } finally {
            await withDatabase( async ( db ) => {
                await db.run( "DELETE FROM conflicts WHERE id = 'synthetic-two'" );
                await db.run( "DELETE FROM anomalies WHERE version_id = ?", [ theirs ] );
                await db.run( "UPDATE versions SET release_id = NULL WHERE id = ?", [ theirs ] );
            } );
        }
    } );

    // The version view finds the version's release in one read and asks the release in another. Abandoned between them, the release met a
    // TypeError there that nothing named, a 500, where the release screen names it (plan 9b's final review, deferred minors; Task 7's ledger).
    it( "a release abandoned between the version's reads is said by name, never a 500", async () => {
        const { developmentVersionView } = require( "#studio/development" );
        const release = ( await versionOf( "CL008" ) ).release;
        assert.equal( release.status, "returned" );
        const session = { user: { roles: [ "studio:editor" ] }, studio: { key: "local:editor", editorSpecs: null } };
        await withDatabase( async ( db ) => {
            let abandoned = false;
            // The release is abandoned just before the second read asks it, as another editor's withdrawal of its last version would.
            const racing = new Proxy( db, { get: ( target, name ) => {
                if ( name !== "get" ) {
                    return typeof target[ name ] === "function" ? target[ name ].bind( target ) : target[ name ];
                }
                return async ( sql, params ) => {
                    if ( !abandoned && sql.startsWith( "SELECT id, status FROM releases WHERE id = ?" ) ) {
                        abandoned = true;
                        await target.run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ release.id ] );
                    }
                    return target.get( sql, params );
                };
            } } );
            try {
                await assert.rejects( developmentVersionView( racing, session, "CL008", "en" ), ( error ) => {
                    assert.deepEqual( [ error.httpCode, error.data && error.data.details ], [ 422, "studio.refused.release-abandoned" ], `${ error.name }: ${ error.message }` );
                    return true;
                } );
                assert.ok( abandoned, "the release was abandoned between the reads" );
            } finally {
                await db.run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release.id ] );
            }
        } );
    } );

    // A register update changes every entry of a list, and the changelog holds one entry each: drawn whole, CL011's would be 39,005 forms on
    // one screen (plan 9b's final review, I2). The view gives a page of a hundred, in the changelog's own order, which is the published order.
    it( "a version's changelog comes a hundred entries at a time, in its order, with the total and the counts that need attention", async () => {
        await load( "CL010", await manyChanged( "CL010", MANY ) );
        const id = await versionId( "CL010" );
        const whole = await withDatabase( ( db ) => loadEntries( db, id ) );
        assert.ok( whole.length >= MANY, `${ whole.length } entries` );
        const first = await versionOf( "CL010" );
        assert.deepEqual( [ first.entries.length, first.offset, first.pageSize, first.total ], [ 100, 0, 100, whole.length ] );
        assert.deepEqual( first.entries.map( ( entry ) => entry.id ), whole.slice( 0, 100 ).map( ( entry ) => entry.id ), "the first hundred, in position order" );
        const second = await versionOf( "CL010", "editor", 100 );
        assert.deepEqual( [ second.offset, second.total ], [ 100, whole.length ] );
        assert.deepEqual( second.entries.map( ( entry ) => entry.id ), whole.slice( 100, 200 ).map( ( entry ) => entry.id ), "the next, from where the first ended" );
        assert.deepEqual( ( await versionOf( "CL010", "editor", whole.length ) ).entries, [], "past the last, none" );
        // The counts are the whole changelog's, whatever the page: a detected change has no text yet, so each lacks both languages.
        const blank = ( text ) => typeof text !== "string" || text.trim() === "";
        const expected = { missing: whole.filter( ( entry ) => blank( entry.text_bg ) || blank( entry.text_en ) ).length, flagged: whole.filter( ( entry ) => entry.flagged ).length };
        assert.deepEqual( first.attention, expected );
        assert.deepEqual( second.attention, expected );
        assert.ok( expected.missing >= MANY, "the detected changes are counted as missing a translation" );
        // An entry corrected on the second page counts as translated, and one flagged counts as such, on every page.
        const [ one ] = second.entries;
        assert.equal( ( await save( "editor", { version: id, corrections: [ { entry: one.id, revision: one.revision, textBg: "Поправено", textEn: "Corrected" } ] } ) ).status, 200 );
        await withDatabase( ( db ) => db.run( "UPDATE changelog_entries SET flagged = 1 WHERE id = ?", [ whole[ 0 ].id ] ) );
        assert.deepEqual( ( await versionOf( "CL010" ) ).attention, { missing: expected.missing - 1, flagged: expected.flagged + ( whole[ 0 ].flagged ? 0 : 1 ) } );
        await withDatabase( ( db ) => db.run( "UPDATE changelog_entries SET flagged = ? WHERE id = ?", [ whole[ 0 ].flagged ? 1 : 0, whole[ 0 ].id ] ) );
        // An offset is a whole number, written in digits, up to PostgreSQL's int4; anything else is refused by name.
        for ( const offset of [ "-1", "1.5", "ten", "", "3000000000", "1e3", "0x10", encodeURIComponent( "1\u0000" ) ] ) {
            await refusalOf( await view( `development-version?spec=CL010&offset=${ offset }`, sessions.get( "editor" ) ), 422, "studio.refused.bad-offset", `offset ${ JSON.stringify( offset ) }` );
        }
        await refusalOf( await view( "development-version?spec=CL010&offset=1&offset=2", sessions.get( "editor" ) ), 422, "studio.refused.bad-offset", "an offset given twice" );
    } );

    // Last: it leaves CL009's development version under review.
    it( "a correction on a version under review is refused with its label, and the screen reads it as not editable", async () => {
        const version = await versionId( "CL009" );
        const entry = ( await versionOf( "CL009" ) ).entries[ 0 ];
        await withDatabase( async ( db ) => submitRelease( db, { versions: [ version ], summary: { bg: "Синтетично издание за тестовете", en: "A synthetic release for the tests" },
            actor: "local:editor", now: new Date() } ) );
        const before = await snapshot( "CL009" );
        await refusalOf( await save( "editor", { version: version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: "Under review" } ] } ), 422, "studio.refused.under-review", "under review" );
        assert.equal( await snapshot( "CL009" ), before, "nothing written" );
        const reading = await versionOf( "CL009" );
        assert.deepEqual( [ reading.editable, reading.release.status, reading.canSubmit, reading.blockers ], [ false, "review", false, [ "released" ] ] );
        const listed = ( await dataOf( await view( "development", sessions.get( "reader" ) ), "reader" ) ).versions.find( ( one ) => one.spec === "CL009" );
        assert.equal( listed.release.status, "review" );
    } );

    // CL008's version is still in development here: CL009's is under review by now.
    describe( "the Development screen, in Chromium", () => {
        let browser = null;
        let skip = null;

        before( async () => {
            const { chromium } = require( "playwright" );
            try {
                browser = await chromium.launch();
            } catch ( error ) {
                if ( IN_CI ) {
                    throw new Error( "Chromium is not installed: CI runs `npx playwright install --with-deps chromium` first.", { cause: error } );
                }
                skip = "Chromium is not installed (npx playwright install chromium)";
            }
            // An entry or two to correct, whatever the tests above left of CL008's changelog.
            const version = await versionId( "CL008" );
            const response = await save( "editor", { version: version, corrections: [
                { add: { category: "non-breaking", textBg: "Първа добавена промяна", textEn: "A first added change" } },
                { add: { category: "breaking", textBg: "Втора добавена промяна", textEn: "A second added change" } }
            ] } );
            assert.equal( response.status, 200, await response.clone().text() );
        } );
        after( async () => {
            if ( browser !== null ) {
                await browser.close();
            }
        } );

        // The screen, signed in as the person, in English unless another language is asked, with a version open: CL008's unless another is.
        const open = async ( username, spec = "CL008", language = "en" ) => {
            const context = await browser.newContext();
            const page = await context.newPage();
            const session = await signIn( portal.url, username );
            await context.addCookies( session.cookie.split( "; " ).map( ( pair ) => ( { name: pair.slice( 0, pair.indexOf( "=" ) ), value: pair.slice( pair.indexOf( "=" ) + 1 ), url: portal.url } ) ) );
            await page.goto( new URL( `/language/${ language }`, portal.url ).href );
            await page.goto( new URL( "/app/development", portal.url ).href );
            await page.waitForSelector( "#ti-development-list" );
            await page.click( `#ti-development-list button[data-spec="${ spec }"]` );
            await page.waitForSelector( "#ti-development-entries" );
            await page.waitForLoadState( "networkidle" );
            return { context, page };
        };
        const saves = ( page ) => {
            const sent = [];
            page.on( "request", ( request ) => request.method() === "POST" && new URL( request.url() ).pathname === "/app/changelog-save" && sent.push( request.postData() ) );
            return sent;
        };
        const textarea = ( entry, language ) => `#ti-development-${ language }-${ entry.id }`;
        const said = ( page, text ) => page.waitForFunction( ( wanted ) => document.querySelector( "#ti-development-status" ).textContent.includes( wanted ), text );

        it( "saves what was typed once, even when Save is pressed twice, and shows it saved", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const [ first, second ] = ( await versionOf( "CL008" ) ).entries.slice( -2 );
            const { context: browserContext, page } = await open( "editor" );
            try {
                const sent = saves( page );
                await page.fill( textarea( first, "en" ), "Browser wording of the first" );
                await page.fill( textarea( second, "bg" ), "Браузърен текст на втората" );
                assert.equal( await page.$eval( "#ti-development-save", ( element ) => element.disabled ), false );
                await page.evaluate( "( () => { const data = Alpine.$data( document.querySelector( '[x-data=\"tiStudioDevelopment\"]' ) ); data.save(); data.save(); } )()" );
                await said( page, "saved" );
                assert.equal( sent.length, 1, "one request, however often Save is pressed" );
                const now = new Map( ( await versionOf( "CL008" ) ).entries.map( ( entry ) => [ entry.id, entry ] ) );
                assert.equal( now.get( first.id ).textEn, "Browser wording of the first" );
                assert.equal( now.get( second.id ).textBg, "Браузърен текст на втората" );
                assert.equal( await page.$eval( "#ti-development-save", ( element ) => element.disabled ), true, "nothing left to save" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "shows the newer entry in place of a stale one, says why, and keeps the other corrections", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const [ first, second ] = ( await versionOf( "CL008" ) ).entries.slice( -2 );
            const { context: browserContext, page } = await open( "editor" );
            try {
                await page.fill( textarea( first, "en" ), "My wording of the first" );
                await page.fill( textarea( second, "en" ), "My wording of the second" );
                // Somebody else saves the first entry while this screen is open.
                const newer = await versionOf( "CL008" );
                const current = newer.entries.find( ( entry ) => entry.id === first.id );
                assert.equal( ( await save( "editor", { version: newer.version, corrections: [ { entry: first.id, revision: current.revision, textEn: "Their wording of the first" } ] } ) ).status, 200 );
                await page.click( "#ti-development-save" );
                await said( page, "altered" );
                assert.equal( await page.inputValue( textarea( first, "en" ) ), "Their wording of the first", "the newer entry replaces the edited one" );
                assert.equal( await page.inputValue( textarea( second, "en" ) ), "My wording of the second", "the other correction is kept" );
                assert.equal( await page.$eval( "#ti-development-save", ( element ) => element.disabled ), false, "and still to be saved" );
                // Saved again: the kept correction goes through against its own revision.
                await page.click( "#ti-development-save" );
                await said( page, "saved" );
                const now = new Map( ( await versionOf( "CL008" ) ).entries.map( ( entry ) => [ entry.id, entry ] ) );
                assert.equal( now.get( first.id ).textEn, "Their wording of the first" );
                assert.equal( now.get( second.id ).textEn, "My wording of the second" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "marks a missing translation and a dropped entry in words, and gives a reader no form", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const version = await versionOf( "CL008" );
            const target = version.entries[ version.entries.length - 1 ];
            assert.equal( ( await save( "editor", { version: version.version, corrections: [ { entry: target.id, revision: target.revision, textEn: null, dropped: true } ] } ) ).status, 200 );
            const { context: browserContext, page } = await open( "reader" );
            try {
                assert.equal( await page.$( "#ti-development-save" ), null, "no Save for a reader" );
                assert.equal( await page.$( "textarea" ), null, "no form for a reader" );
                assert.match( await page.$eval( "#ti-development-note", ( element ) => element.textContent ), /not change/ );
                const marks = await page.$$eval( "#ti-development-entries li strong", ( elements ) => elements.map( ( element ) => element.textContent.trim() ) );
                assert.ok( marks.includes( "Dropped" ), marks.join( "|" ) );
                assert.ok( marks.includes( "English text missing" ), marks.join( "|" ) );
                // The category is read as well as the texts, in the person's language (design §6.2).
                const categories = await page.$$eval( "#ti-development-entries .ti-development-category", ( elements ) => elements.map( ( element ) => element.textContent.trim() ) );
                assert.equal( categories.length, version.entries.length, "each entry shows its category" );
                assert.ok( categories.every( ( text ) => [ "Breaking", "Non-breaking", "Dropped from the plan" ].includes( text ) ), categories.join( "|" ) );
                assert.equal( await page.$( "#ti-development-add-button" ), null, "no form to add an entry for a reader" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "shows the category to an editor too, beside the form", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor" );
            try {
                const categories = await page.$$eval( "#ti-development-entries .ti-development-category", ( elements ) => elements.length );
                assert.equal( categories, ( await versionOf( "CL008" ) ).entries.length );
            } finally {
                await browserContext.close();
            }
        } );

        it( "an editor adds an entry and saves it, recorded under their key; the form is theirs alone", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const before = ( await versionOf( "CL008" ) ).entries.length;
            const { context: browserContext, page } = await open( "editor" );
            try {
                assert.equal( await page.$eval( "#ti-development-add-button", ( element ) => element.disabled ), true, "nothing to add yet" );
                await page.selectOption( "#ti-development-add-category", "breaking" );
                await page.fill( "#ti-development-add-bg", "Добавена от екрана промяна" );
                await page.fill( "#ti-development-add-en", "A change added from the screen" );
                await page.click( "#ti-development-add-button" );
                assert.equal( await page.$$eval( "#ti-development-queued li", ( elements ) => elements.length ), 1, "queued, not saved yet" );
                assert.equal( ( await versionOf( "CL008" ) ).entries.length, before, "nothing written by queueing" );
                assert.equal( await page.inputValue( "#ti-development-add-en" ), "", "the form is clear for the next one" );
                await page.click( "#ti-development-save" );
                await said( page, "saved" );
                const after = await versionOf( "CL008" );
                const added = after.entries.find( ( entry ) => entry.textEn === "A change added from the screen" );
                assert.ok( added, "the entry is there" );
                assert.deepEqual( [ after.entries.length, added.category, added.textBg, added.origin ], [ before + 1, "breaking", "Добавена от екрана промяна", "editor" ] );
                const log = await withDatabase( async ( db ) => db.all( "SELECT actor, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no DESC", [ after.version ] ) );
                assert.equal( log[ 0 ].actor, "local:editor" );
                assert.ok( JSON.parse( log[ 0 ].edits ).changelog.some( ( one ) => one.add ) );
                assert.equal( await page.$$eval( "#ti-development-queued li", ( elements ) => elements.length ), 0, "the queue is emptied by the save" );
                // Drawn once saved: headed by its category and the start of its text, never by its ID, and with no empty Before and After.
                const drawn = await page.$eval( `#ti-development-entry-${ added.id }`, ( heading ) => {
                    const item = heading.closest( "li" );
                    const shown = ( element ) => element.offsetParent !== null;
                    return { heading: heading.textContent, values: [ ...item.querySelectorAll( "dt" ) ].filter( shown ).map( ( term ) => term.textContent.trim() ) };
                } );
                assert.equal( drawn.heading, "Change: Breaking · A change added from the screen" );
                assert.ok( !drawn.heading.includes( added.id ), "not its ID" );
                assert.ok( !drawn.values.includes( "Before" ) && !drawn.values.includes( "After" ), drawn.values.join( "|" ) );
            } finally {
                await browserContext.close();
            }
        } );

        it( "moves focus to the version's title on Open, and to the list's heading on Back", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor" );
            try {
                const active = () => page.evaluate( () => document.activeElement && document.activeElement.id );
                assert.equal( await active(), "ti-development-version-title", "after Open" );
                await page.click( "#ti-development-back" );
                await page.waitForSelector( "#ti-development-list" );
                await page.waitForFunction( () => document.activeElement && document.activeElement.id === "ti-development-list-title", null, { timeout: 5000 } ).catch( () => {} );
                assert.equal( await active(), "ti-development-list-title", "after Back" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "holds every control while a save is on its way, so that nothing typed is overwritten", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const [ , second ] = ( await versionOf( "CL008" ) ).entries.slice( -2 );
            const { context: browserContext, page } = await open( "editor" );
            try {
                let arrive = null;
                let release = null;
                const arrived = new Promise( ( resolve ) => {
                    arrive = resolve;
                } );
                const released = new Promise( ( resolve ) => {
                    release = resolve;
                } );
                await page.route( ( url ) => url.pathname === "/app/changelog-save", async ( route ) => {
                    const response = await route.fetch();
                    arrive();
                    await released;
                    await route.fulfill( { response: response } ).catch( () => {} );
                } );
                await page.fill( textarea( second, "en" ), "Typed before the save" );
                await page.click( "#ti-development-save" );
                await arrived;
                const disabled = ( selector ) => page.$eval( selector, ( element ) => element.disabled );
                for ( const selector of [ textarea( second, "en" ), textarea( second, "bg" ), `#ti-development-category-${ second.id }`, `#ti-development-dropped-${ second.id }`,
                    "#ti-development-add-category", "#ti-development-add-bg", "#ti-development-add-en", "#ti-development-add-button" ] ) {
                    assert.equal( await disabled( selector ), true, `${ selector } while saving` );
                }
                release();
                await said( page, "saved" );
                for ( const selector of [ textarea( second, "en" ), "#ti-development-add-bg" ] ) {
                    assert.equal( await disabled( selector ), false, `${ selector } after` );
                }
            } finally {
                await browserContext.close();
            }
        } );

        it( "keeps text typed in the add form but not yet added through a save, and does not let Back leave without asking", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const [ , second ] = ( await versionOf( "CL008" ) ).entries.slice( -2 );
            const { context: browserContext, page } = await open( "editor" );
            try {
                await page.fill( "#ti-development-add-bg", "Започнат, но недобавен текст" );
                await page.fill( "#ti-development-add-en", "A started text, not added" );
                // Only text in the form, nothing to save: Back asks first, and Save has nothing to send.
                assert.equal( await page.$eval( "#ti-development-save", ( element ) => element.disabled ), true, "no correction to save" );
                await page.click( "#ti-development-back" );
                await said( page, "Save or discard" );
                assert.ok( await page.$( "#ti-development-version" ), "still on the version" );
                // A correction saved beside it: the text in the form is still there afterwards.
                await page.fill( textarea( second, "en" ), "Saved beside a started text" );
                await page.click( "#ti-development-save" );
                await said( page, "saved" );
                assert.equal( await page.inputValue( "#ti-development-add-bg" ), "Започнат, но недобавен текст", "the Bulgarian text is kept" );
                assert.equal( await page.inputValue( "#ti-development-add-en" ), "A started text, not added", "the English text is kept" );
                // Discarding clears it.
                await page.click( "#ti-development-discard" );
                assert.equal( await page.inputValue( "#ti-development-add-en" ), "" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "keeps focus in the add form after Add and after Remove, and names each Remove button by its row", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor" );
            try {
                const active = () => page.evaluate( () => document.activeElement && document.activeElement.id );
                // Focus is moved once the screen has drawn, a moment after the click: waited for, and then asserted either way.
                const focused = async ( id, message ) => {
                    await page.waitForFunction( ( wanted ) => document.activeElement && document.activeElement.id === wanted, id, { timeout: 3000 } ).catch( () => {} );
                    assert.equal( await active(), id, message );
                };
                const queue = async ( bg ) => {
                    await page.fill( "#ti-development-add-bg", bg );
                    await page.click( "#ti-development-add-button" );
                };
                await queue( "Първа опашка" );
                await focused( "ti-development-add-bg", "after Add, in the form's first text field" );
                await queue( "Втора опашка" );
                await queue( "Трета опашка" );
                const names = await page.$$eval( "#ti-development-queued button", ( elements ) => elements.map( ( element ) => element.getAttribute( "aria-label" ) ) );
                assert.equal( names.length, 3 );
                assert.equal( new Set( names ).size, 3, `each Remove has a name of its own: ${ names.join( " | " ) }` );
                assert.ok( names.every( ( name ) => name.startsWith( "Remove" ) ), "the visible word is in the name (WCAG 2.5.3)" );
                const ids = await page.$$eval( "#ti-development-queued button", ( elements ) => elements.map( ( element ) => element.id ) );
                await page.click( `#${ ids[ 0 ] }` );
                await focused( ids[ 1 ], "after Remove, on the next one's Remove" );
                await page.click( `#${ ids[ 2 ] }` );
                await focused( ids[ 1 ], "the last gone: on the one before" );
                await page.click( `#${ ids[ 1 ] }` );
                await focused( "ti-development-add-category", "none left: the form's first field" );
            } finally {
                await browserContext.close();
            }
        } );

        // CL010's changelog holds more entries than a page (the view's test above loads it): the screen draws a hundred, says how many there
        // are and how many need attention, and "Show more" adds the next after them (plan 9b's final review, I2).
        const entriesDrawn = ( page ) => page.$$eval( "#ti-development-entries > li", ( elements ) => elements.length );
        const focusedOn = async ( page, id, message ) => {
            await page.waitForFunction( ( wanted ) => document.activeElement && document.activeElement.id === wanted, id, { timeout: 5000 } ).catch( () => {} );
            assert.equal( await page.evaluate( () => document.activeElement && document.activeElement.id ), id, message );
        };

        it( "draws a long changelog a hundred entries at a time, and Show more adds the next after them with focus on the first it adds", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const whole = await withDatabase( async ( db ) => loadEntries( db, await versionId( "CL010" ) ) );
            const { attention } = await versionOf( "CL010" );
            const { context: browserContext, page } = await open( "editor", "CL010" );
            try {
                assert.equal( await entriesDrawn( page ), 100, "one page drawn" );
                assert.equal( await page.textContent( "#ti-development-entries-count" ),
                    `Shown 100 of ${ whole.length } · missing a translation: ${ attention.missing } · to check: ${ attention.flagged }` );
                await page.click( "#ti-development-more" );
                await page.waitForFunction( ( wanted ) => document.querySelectorAll( "#ti-development-entries > li" ).length === wanted, Math.min( 200, whole.length ) );
                await focusedOn( page, `ti-development-entry-${ whole[ 100 ].id }`, "on the first entry Show more added" );
                const drawn = await page.$$eval( "#ti-development-entries > li h3", ( elements ) => elements.map( ( element ) => element.id ) );
                assert.deepEqual( drawn, whole.slice( 0, drawn.length ).map( ( entry ) => `ti-development-entry-${ entry.id }` ), "in the changelog's own order, the next page after the first" );
                assert.match( await page.textContent( "#ti-development-entries-count" ), new RegExp( `^Shown ${ drawn.length } of ${ whole.length } ` ) );
                if ( whole.length <= 200 ) {
                    assert.equal( await page.$( "#ti-development-more" ), null, "nothing more to show" );
                }
            } finally {
                await browserContext.close();
            }
        } );

        it( "saves a correction made on an entry of the second page, and keeps every page drawn", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const second = ( await versionOf( "CL010", "editor", 100 ) ).entries;
            const target = second[ 5 ];
            const { context: browserContext, page } = await open( "editor", "CL010" );
            try {
                await page.click( "#ti-development-more" );
                await page.waitForSelector( textarea( target, "en" ) );
                const drawn = await entriesDrawn( page );
                await page.fill( textarea( target, "en" ), "Corrected on the second page" );
                await page.click( "#ti-development-save" );
                await said( page, "saved" );
                const now = ( await versionOf( "CL010", "editor", 100 ) ).entries.find( ( entry ) => entry.id === target.id );
                assert.deepEqual( [ now.textEn, now.revision ], [ "Corrected on the second page", target.revision + 1 ], "saved against its own revision" );
                // Read again as far as it was drawn: the entry is still on the screen, as saved, and nothing to save is left.
                assert.equal( await entriesDrawn( page ), drawn );
                assert.equal( await page.inputValue( textarea( target, "en" ) ), "Corrected on the second page" );
                assert.equal( await page.$eval( "#ti-development-save", ( element ) => element.disabled ), true );
            } finally {
                await browserContext.close();
            }
        } );

        // The data layer writes an upload's content with a blocking anomaly that stands for its check until the check lands (plan 9b's final
        // review, I1). The importer's messages are English; this one is the studio's own, and is said in the screen's language.
        it( "names an upload's content not yet checked by its label, in the screen's language", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const id = await versionId( "CL008" );
            const catalogue = require( "../studio/labels.json" );
            const { createAnomaly } = require( "@health-dev-portal/spec-model/anomalies" );
            const unchecked = createAnomaly( "unchecked-content", null );
            await withDatabase( ( db ) => db.run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9401, NULL, ?, ?, ?, NULL, NULL, NULL, '{}' )",
                [ id, unchecked.type, unchecked.level, unchecked.message ] ) );
            try {
                for ( const language of [ "bg", "en" ] ) {
                    const { context: browserContext, page } = await open( "editor", "CL008", language );
                    try {
                        const lines = await page.$$eval( "#ti-development-version li span[lang]", ( elements ) => elements.map( ( element ) => [ element.textContent, element.getAttribute( "lang" ) ] ) );
                        const text = catalogue.studio.anomaly[ "unchecked-content" ][ language ];
                        assert.ok( lines.some( ( [ shown, lang ] ) => shown === text && lang === language ), `${ language }: ${ JSON.stringify( lines ) }` );
                        assert.ok( !lines.some( ( [ shown ] ) => shown === unchecked.message ), "not the data layer's English sentence" );
                    } finally {
                        await browserContext.close();
                    }
                }
            } finally {
                await withDatabase( ( db ) => db.run( "DELETE FROM anomalies WHERE version_id = ? AND anomaly_no = 9401", [ id ] ) );
            }
        } );
    } );
} );
