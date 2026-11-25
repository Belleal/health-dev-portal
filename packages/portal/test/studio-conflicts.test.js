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
 * Conflicts (plan 9b, Task 9), against a real server on a copy of the seed: what an approved change carried into a development
 * version clashed with there, as the Development screen shows it, and an editor's choice of the side to keep. Whoever may see the
 * spec reads its conflicts; only an editor of the spec settles one, and each choice records who made it. A choice made on an entry
 * that has changed since is refused with the conflict as it is now, "combined" waits for plan 10, and a refused choice writes
 * nothing. The conflicts are made through the data layer's own lifecycle (support/rounds.js); the choices go through
 * `/app/conflict-resolve`, as the screen sends them.
 */

/* global document -- the functions handed to `waitForFunction` and `$eval` run in the browser. */

const { after, before, describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
// First: it sets the environment ti-engine reads as it loads.
const { IN_CI, SEEDED, startPortal } = require( "./support/server" );
const { grant, signIn } = require( "./support/staff" );
const { ACTORS, SUMMARY, conflicted, withPortalData } = require( "./support/rounds" );
const { productionContent } = require( "./support/seed" );
const { loadEntries } = require( "@health-dev-portal/data/changelog" );
const { loadIntoDevelopment } = require( "@health-dev-portal/data/development" );
const { EVERY_SPEC, ROLE } = require( "@health-dev-portal/data/staff" );
const { loadItems, loadVersion } = require( "@health-dev-portal/data/versions" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const catalogue = require( "../studio/labels.json" );

const labelOf = ( key ) => key.split( "." ).reduce( ( node, part ) => ( node ? node[ part ] : undefined ), catalogue );

// The shaping is the one place that decides what a reader sees of a conflict, and the seed's lifecycle makes only one kind of it, an
// entry whose description both sides changed. So the kinds it does not make are asked directly.
describe( "A conflict as the screen shows it", () => {

    it( "lists only the fields that differ, a string as itself and anything else as compact JSON, and none on a side that lacks it", () => {
        const { conflictOf } = require( "#studio/conflicts" );
        const shown = conflictOf( { id: "c1", version: "v1", key: "entry:7#1", item: 9, revision: 3,
            base: { key: "7", since: "1.4.6", validUntil: null, description: { bg: "а", en: "a" }, values: [ "1", null ] },
            upstream: { key: "7", since: "1.4.6", validUntil: "1.5.34", description: { en: "a", bg: "а" }, values: [ "1", null ] },
            // Development's value when the change came, which an upload has since replaced: neither choice acts on it, so it is not shown.
            current: { key: "7", since: "1.4.6", validUntil: null, description: { bg: "в", en: "a" }, values: [ "1", null ] },
            now: { key: "7", since: "1.4.6", validUntil: null, description: { bg: "б", en: "a" }, values: [ "1", null ], display: "" } } );
        assert.deepEqual( shown, { id: "c1", key: "entry:7#1", item: 9, revision: 3, fields: [
            { name: "validUntil", base: "null", upstream: "1.5.34", now: "null" },
            // The same fields in another order are the same value, and are written alike, so that they read alike.
            { name: "description", base: "{\"bg\":\"а\",\"en\":\"a\"}", upstream: "{\"bg\":\"а\",\"en\":\"a\"}", now: "{\"bg\":\"б\",\"en\":\"a\"}" },
            // An empty text would show as nothing at all.
            { name: "display", base: null, upstream: null, now: "\"\"" }
        ] } );
        // Removed by the approved change, and by development too: every field it had is the base's alone.
        assert.deepEqual( conflictOf( { id: "c2", version: "v1", key: "entry:8#1", revision: null, base: { key: "8", since: "1.0.0" }, upstream: null, current: { key: "8" }, now: null } ).fields,
            [ { name: "key", base: "8", upstream: null, now: null }, { name: "since", base: "1.0.0", upstream: null, now: null } ] );
        // The same fields on every side: no field is listed.
        assert.deepEqual( conflictOf( { id: "c3", version: "v1", key: "element:P001:a#1", revision: 2, base: { a: 1 }, upstream: { a: 1 }, current: { a: 2 }, now: { a: 1 } } ).fields, [] );
    } );

    // Where an item was read, where it sits, and what is derived from a condition's text are fields the model never compares
    // (`compareContents`); compared here, every conflict listed `source` after an upload (plan 9b's final review).
    it( "lists no field the model never compares, as where an item was read", () => {
        const { conflictOf } = require( "#studio/conflicts" );
        const side = ( row, extra ) => ( { key: "7", description: { bg: "а", en: "a" }, source: { sheet: "CL030", row: row }, depth: row, path: `p${ row }`, parsed: { row: row },
            printed: `r${ row }`, ...extra } );
        const shown = conflictOf( { id: "c4", version: "v1", key: "entry:7#1", revision: 2, base: side( 5 ), upstream: side( 6, { description: { bg: "а", en: "b" } } ),
            current: side( 7 ), now: side( 2 ) } );
        assert.deepEqual( shown.fields.map( ( field ) => field.name ), [ "description" ] );
    } );
} );

describe( "Conflicts", { skip: !SEEDED && "build the seed first: npm run fixtures:fetch, then npm test --workspace packages/portal" }, () => {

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
    } );
    after( async () => {
        if ( portal ) {
            await portal.stop();
        }
    } );

    const data = ( work ) => withPortalData( portal, work );
    const view = ( name, username ) => fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: { accept: "application/json", cookie: sessions.get( username ).cookie } } );
    const dataOf = async ( response, message ) => {
        assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        const body = await response.json();
        assert.equal( body.isSuccessful, true, message );
        return body.data;
    };
    const post = ( service, username, body ) => fetch( `${ portal.url }/app/${ service }`, { method: "POST", redirect: "manual",
        headers: { accept: "application/json", "content-type": "application/json", cookie: sessions.get( username ).cookie, "x-xsrf-token": sessions.get( username ).token, origin: portal.url },
        body: JSON.stringify( body ) } );
    const answerOf = async ( response, message ) => {
        assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        return ( await response.json() ).data;
    };
    // A refusal as the screen reads it: its status and its reason as a label key. Its caching is the framework's own error path, as for any
    // other refusal, so it is not asserted here.
    const refusalOf = async ( response, status, details, message ) => {
        assert.equal( response.status, status, `${ message }: ${ await response.clone().text() }` );
        const body = await response.json();
        assert.equal( body.isSuccessful, false, message );
        if ( details !== undefined ) {
            assert.equal( body.exception.data && body.exception.data.details, details, message );
        }
        return body.exception.data || {};
    };
    const asIs = ( value ) => JSON.parse( JSON.stringify( value ) );
    const conflictsOf = async ( version, username = "editor" ) => dataOf( await view( `conflicts?version=${ encodeURIComponent( version ) }`, username ),
        `conflicts of ${ version } as ${ username }` );
    const versionOf = async ( spec, username = "editor" ) => dataOf( await view( `development-version?spec=${ spec }`, username ), `${ spec } as ${ username }` );
    const resolve = ( username, body ) => post( "conflict-resolve", username, body );
    // Everything a choice could write: the version's items, its conflicts, its changelog and its edit log.
    const snapshot = ( version ) => data( async ( db ) => JSON.stringify( [
        await db.all( "SELECT item_no, data, revision FROM items WHERE version_id = ? ORDER BY item_no", [ version ] ),
        await db.all( "SELECT id, item_key FROM conflicts WHERE version_id = ? ORDER BY id", [ version ] ),
        await loadEntries( db, version ),
        await db.all( "SELECT edit_no, actor, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no", [ version ] )
    ] ) );
    const logOf = ( version ) => data( ( db ) => db.all( "SELECT actor, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no", [ version ] ) );
    // An entry of the development version as it is stored now, by its key.
    const entryOf = ( version, key ) => data( async ( db ) => JSON.parse( ( await loadItems( db, version ) ).find( ( row ) => row.kind === "entry" && row.identity === key ).data ) );
    // An upload of the list over its development version, its last entry's description changed once more, as an editor's would land.
    const uploadedOver = ( spec ) => data( async ( db, store ) => {
        const content = await productionContent( db, spec );
        const last = content.list.entries[ content.list.entries.length - 1 ];
        last.description = { ...last.description, bg: "Синтетично описание от по-късно качване, за тестовете" };
        await loadIntoDevelopment( db, store, spec, content, { actor: ACTORS.editor, now: new Date() } );
    } );

    it( "an editor sees each conflict with its three values", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL030", { items: 2 } ) );
        const seen = await conflictsOf( made.version );
        assert.deepEqual( [ seen.version, seen.spec, seen.editable ], [ made.version, "CL030", true ] );
        // One entry per item, with the item and revision a choice is made against.
        assert.deepEqual( seen.conflicts.map( ( one ) => [ one.id, one.key, one.item, one.revision ] ),
            made.conflicts.map( ( one ) => [ one.id, one.key, one.item, one.revision ] ) );
        assert.ok( seen.conflicts.every( ( one ) => Number.isInteger( one.item ) ), "each item named by its number" );
        for ( const [ index, one ] of seen.conflicts.entries() ) {
            const stored = made.conflicts[ index ];
            // Development changed the Bulgarian description and the approved change the English one: the description is the one field that
            // differs, and each side's value is its own.
            assert.deepEqual( one.fields.map( ( field ) => field.name ), [ "description" ], one.key );
            const [ field ] = one.fields;
            // Nothing has changed the entry since the carry, so development's value now is still the one it had when the change came.
            assert.deepEqual( [ JSON.parse( field.base ), JSON.parse( field.upstream ), JSON.parse( field.now ) ],
                [ stored.base.description, stored.upstream.description, stored.current.description ], one.key );
            assert.match( JSON.parse( field.now ).bg, /от разработката/ );
            assert.match( JSON.parse( field.upstream ).en, /approved/ );
        }
        // The version says how many are open, and that they keep it from being submitted.
        const version = await versionOf( "CL030" );
        assert.deepEqual( [ version.conflicts, version.canSubmit, version.blockers ], [ 2, false, [ "conflict" ] ] );
        // A reader and an approver read the same conflicts, and settle none.
        for ( const username of [ "reader", "approver" ] ) {
            const theirs = await conflictsOf( made.version, username );
            assert.deepEqual( [ theirs.editable, theirs.conflicts ], [ false, seen.conflicts ], username );
        }
        assert.equal( JSON.stringify( seen ).includes( "local:" ), false, "no identity key" );
        // A studio admin with no other role, and a person with none, read no conflict.
        for ( const username of [ "admin", "nobody" ] ) {
            await refusalOf( await view( `conflicts?version=${ made.version }`, username ), 403, undefined, username );
        }
        await refusalOf( await view( "conflicts", "editor" ), 422, "studio.refused.no-version", "no version named" );
        await refusalOf( await view( `conflicts?version=${ encodeURIComponent( "a\u0000b" ) }`, "editor" ), 422, "studio.refused.no-version", "a NUL in the version" );
        await refusalOf( await view( "conflicts?version=no-such-version", "editor" ), 404, "studio.refused.no-version", "no such version" );
        await refusalOf( await view( `conflicts?version=${ made.upstream }`, "editor" ), 404, "studio.refused.no-version", "a version in implementation" );
    } );

    it( "keeping the approved side applies it and records who did", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL032" ) );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        const key = made.conflicts[ 0 ].upstream.key;
        const choice = { conflict: seen.id, choose: "upstream", item: seen.item, revision: seen.revision };
        // Only an editor of the spec chooses, and a refusal writes nothing.
        const before = await snapshot( made.version );
        for ( const username of [ "editor-cl009", "reader", "approver", "admin", "nobody" ] ) {
            await refusalOf( await resolve( username, choice ), 403, undefined, username );
        }
        assert.equal( await snapshot( made.version ), before, "nothing written by a refusal" );

        const logged = ( await logOf( made.version ) ).length;
        await answerOf( await resolve( "editor", choice ), "kept the approved" );
        assert.deepEqual( ( await entryOf( made.version, key ) ).description, made.conflicts[ 0 ].upstream.description, "the entry holds the approved description" );
        assert.deepEqual( ( await conflictsOf( made.version ) ).conflicts, [] );
        // Applied as an edit, recorded under the editor's key.
        const log = await logOf( made.version );
        assert.ok( log.length > logged );
        const last = log[ log.length - 1 ];
        assert.equal( last.actor, ACTORS.editor );
        assert.deepEqual( JSON.parse( last.edits ).map( ( edit ) => edit.op ), [ "update" ] );
        assert.equal( ( await versionOf( "CL032" ) ).conflicts, 0 );
    } );

    it( "keeping their own records who did", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL033" ) );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        const key = made.conflicts[ 0 ].current.key;
        const was = await entryOf( made.version, key );
        await answerOf( await resolve( "editor", { conflict: seen.id, choose: "current", item: seen.item, revision: seen.revision } ), "kept mine" );
        assert.deepEqual( await entryOf( made.version, key ), was, "the development version's entry is as it was" );
        assert.deepEqual( ( await conflictsOf( made.version ) ).conflicts, [] );
        const log = await logOf( made.version );
        const last = log[ log.length - 1 ];
        assert.deepEqual( [ last.actor, JSON.parse( last.edits ) ], [ ACTORS.editor, { conflict: seen.key, kept: "current" } ] );
    } );

    it( "a stale revision is refused", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL034" ) );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        assert.doesNotMatch( JSON.stringify( seen ), /по-късно качване/ );
        // An upload lands after the screen read the conflict: the entry the choice is made on has changed since.
        await uploadedOver( "CL034" );
        const before = await snapshot( made.version );
        const refused = await refusalOf( await resolve( "editor", { conflict: seen.id, choose: "upstream", item: seen.item, revision: seen.revision } ), 409, "studio.refused.stale", "stale" );
        // The conflict as it is now, for the screen to show in place of the one the choice was made on: the person's value is the upload's.
        assert.deepEqual( [ refused.conflict.id, refused.conflict.revision ], [ seen.id, seen.revision + 1 ] );
        assert.match( JSON.parse( refused.conflict.fields.find( ( field ) => field.name === "description" ).now ).bg, /по-късно качване/, "the newer value is shown" );
        assert.deepEqual( asIs( refused.conflict ), ( await conflictsOf( made.version ) ).conflicts[ 0 ] );
        assert.equal( await snapshot( made.version ), before, "nothing written" );
        // Chosen again, now that the uploaded value is shown, it is settled.
        await answerOf( await resolve( "editor", { conflict: seen.id, choose: "upstream", item: refused.conflict.item, revision: refused.conflict.revision } ), "chosen again" );
        assert.deepEqual( ( await conflictsOf( made.version ) ).conflicts, [] );
    } );

    it( "an upload over a conflicted version shows its value as the person's, and keeping theirs keeps what was shown", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL047" ) );
        const [ before ] = ( await conflictsOf( made.version ) ).conflicts;
        await uploadedOver( "CL047" );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        assert.equal( seen.revision, before.revision + 1 );
        const description = seen.fields.find( ( field ) => field.name === "description" );
        assert.match( JSON.parse( description.now ).bg, /по-късно качване/, "the person's value is the one the upload left" );
        await answerOf( await resolve( "editor", { conflict: seen.id, choose: "current", item: seen.item, revision: seen.revision } ), "kept mine" );
        assert.deepEqual( ( await entryOf( made.version, made.conflicts[ 0 ].current.key ) ).description, JSON.parse( description.now ), "what was shown is what was kept" );
    } );

    // The route to combining the two sides is an upload (design §6.5). A file's rows are not the workbook's, so every entry's `source` changes
    // with it: compared as the screen once compared the sides, each conflict listed `source` beside the field that does differ.
    it( "after an upload through the route, a conflict lists only the fields that differ, never where the entry was read", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL048" ) );
        const content = await data( async ( db ) => ( await loadVersion( db, made.version ) ).content );
        const editor = sessions.get( "editor" );
        const uploaded = await fetch( `${ portal.url }/app/upload/CL048?step=load`, { method: "POST", redirect: "manual",
            headers: { accept: "application/json", "content-type": "application/octet-stream", "x-upload-name": encodeURIComponent( "CL048.csv" ), cookie: editor.cookie,
                "x-xsrf-token": editor.token, origin: portal.url }, body: Buffer.from( codeListCsv( content ) ) } );
        assert.equal( uploaded.status, 200, await uploaded.clone().text() );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        const [ before ] = made.conflicts;
        assert.notDeepEqual( ( await entryOf( made.version, before.current.key ) ).source, before.base.source, "the upload moved the entry's source" );
        assert.deepEqual( seen.fields.map( ( field ) => field.name ), [ "description" ] );
    } );

    it( "combined is refused until plan 10", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL035" ) );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        const before = await snapshot( made.version );
        await refusalOf( await resolve( "editor", { conflict: seen.id, choose: "combined", item: seen.item, revision: seen.revision } ), 422, "studio.refused.conflict-combined", "combined" );
        await refusalOf( await resolve( "editor", { conflict: seen.id, choose: "both", item: seen.item, revision: seen.revision } ), 422, "studio.refused.conflict-choice", "no such choice" );
        assert.equal( await snapshot( made.version ), before, "nothing written" );
        assert.equal( ( await conflictsOf( made.version ) ).conflicts.length, 1, "the conflict stays open" );
    } );

    it( "a choice not in the form the screen sends is refused by name, and writes nothing", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL037" ) );
        const [ seen ] = ( await conflictsOf( made.version ) ).conflicts;
        const before = await snapshot( made.version );
        const malformed = [
            [ "an empty body", {} ],
            [ "no conflict", { choose: "current", item: seen.item, revision: seen.revision } ],
            [ "a conflict that is a number", { conflict: 7, choose: "current", item: seen.item, revision: seen.revision } ],
            [ "an empty conflict", { conflict: "", choose: "current", item: seen.item, revision: seen.revision } ],
            // PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021): refused here, never met there as a 500.
            [ "a NUL in the conflict", { conflict: `${ seen.id }\u0000`, choose: "current", item: seen.item, revision: seen.revision } ],
            [ "no choice", { conflict: seen.id, item: seen.item, revision: seen.revision } ],
            [ "a choice that is a number", { conflict: seen.id, choose: 1, item: seen.item, revision: seen.revision } ],
            [ "a NUL in the choice", { conflict: seen.id, choose: "current\u0000", item: seen.item, revision: seen.revision } ],
            // The data layer names the choice in its sentence; a quote in it would make a sentence the studio does not know, and a 500.
            [ "a choice with a quote in it", { conflict: seen.id, choose: "a\"b", item: seen.item, revision: seen.revision } ],
            [ "no revision", { conflict: seen.id, choose: "upstream" } ],
            [ "a revision that is text", { conflict: seen.id, choose: "upstream", item: seen.item, revision: String( seen.revision ) } ],
            [ "a revision of zero", { conflict: seen.id, choose: "upstream", item: seen.item, revision: 0 } ],
            [ "a negative revision", { conflict: seen.id, choose: "upstream", item: seen.item, revision: -1 } ],
            [ "a fractional revision", { conflict: seen.id, choose: "upstream", item: seen.item, revision: 1.5 } ],
            // Past PostgreSQL's int4, the revision column's type.
            [ "a revision out of range", { conflict: seen.id, choose: "upstream", item: seen.item, revision: 3000000000 } ],
            [ "a revision far out of range", { conflict: seen.id, choose: "upstream", item: seen.item, revision: 1e300 } ],
            // The item a choice was made on is named by its number as well as its revision: another item put under the same key can reach the
            // same revision (CodeRabbit on PR 11). Both are numbers, or both `null` for an item development lacks.
            [ "no item", { conflict: seen.id, choose: "upstream", revision: seen.revision } ],
            [ "an item that is text", { conflict: seen.id, choose: "upstream", item: String( seen.item ), revision: seen.revision } ],
            [ "an item of zero", { conflict: seen.id, choose: "upstream", item: 0, revision: seen.revision } ],
            [ "an item out of range", { conflict: seen.id, choose: "upstream", item: 3000000000, revision: seen.revision } ],
            [ "no item, with a revision", { conflict: seen.id, choose: "upstream", item: null, revision: seen.revision } ],
            [ "an item, with no revision", { conflict: seen.id, choose: "upstream", item: seen.item, revision: null } ],
            [ "a field it does not know", { conflict: seen.id, choose: "current", item: seen.item, revision: seen.revision, data: {} } ]
        ];
        for ( const [ name, body ] of malformed ) {
            const refused = await refusalOf( await resolve( "editor", body ), 422, undefined, name );
            assert.match( refused.details, /^studio\.refused\./, name );
            assert.ok( labelOf( refused.details ), `${ name }: ${ refused.details } is a label` );
        }
        // A conflict that is none is told so by name.
        await refusalOf( await resolve( "editor", { conflict: "no-such-conflict", choose: "current", item: 1, revision: 1 } ), 422, "studio.refused.conflict-settled", "no such conflict" );
        assert.equal( await snapshot( made.version ), before, "nothing written" );
        // And so is one settled already.
        await answerOf( await resolve( "editor", { conflict: seen.id, choose: "current", item: seen.item, revision: seen.revision } ), "settled" );
        await refusalOf( await resolve( "editor", { conflict: seen.id, choose: "current", item: seen.item, revision: seen.revision } ), 422, "studio.refused.conflict-settled", "settled already" );
    } );

    it( "a conflict on another's spec is refused", async () => {
        const other = await data( ( db, store ) => conflicted( db, store, "CL012" ) );
        const own = await data( ( db, store ) => conflicted( db, store, "CL009" ) );
        const [ seen ] = ( await conflictsOf( other.version ) ).conflicts;
        const before = await snapshot( other.version );
        // A limited editor neither reads nor settles another's spec's conflict, whatever the choice says.
        await refusalOf( await view( `conflicts?version=${ other.version }`, "editor-cl009" ), 403, undefined, "not theirs to read" );
        for ( const choose of [ "upstream", "current", "combined" ] ) {
            await refusalOf( await resolve( "editor-cl009", { conflict: seen.id, choose: choose, item: seen.item, revision: seen.revision } ), 403, undefined, `not theirs to settle: ${ choose }` );
        }
        // A reader and an approver read it, and settle nothing.
        for ( const username of [ "reader", "approver" ] ) {
            assert.equal( ( await conflictsOf( other.version, username ) ).editable, false, username );
            await refusalOf( await resolve( username, { conflict: seen.id, choose: "current", item: seen.item, revision: seen.revision } ), 403, undefined, username );
        }
        assert.equal( await snapshot( other.version ), before, "nothing written" );
        // Their own spec's they read and settle, as themselves.
        const theirs = await conflictsOf( own.version, "editor-cl009" );
        assert.equal( theirs.editable, true );
        const [ mine ] = theirs.conflicts;
        await answerOf( await resolve( "editor-cl009", { conflict: mine.id, choose: "current", item: mine.item, revision: mine.revision } ), "their own" );
        const log = await logOf( own.version );
        assert.equal( log[ log.length - 1 ].actor, "local:editor-cl009" );
    } );

    it( "a version with an open conflict cannot be submitted, and can once it is resolved", async () => {
        const made = await data( ( db, store ) => conflicted( db, store, "CL041", { items: 2 } ) );
        const offered = async () => ( await dataOf( await view( "development", "editor" ), "development" ) ).versions.find( ( one ) => one.spec === "CL041" ).submittable;
        let version = await versionOf( "CL041" );
        assert.deepEqual( [ version.conflicts, version.canSubmit, version.blockers ], [ 2, false, [ "conflict" ] ] );
        assert.equal( await offered(), false );
        await refusalOf( await post( "release-submit", "editor", { versions: [ made.version ], summary: SUMMARY } ), 422, "studio.refused.submit.conflict", "refused while open" );
        const [ first, second ] = ( await conflictsOf( made.version ) ).conflicts;
        await answerOf( await resolve( "editor", { conflict: first.id, choose: "upstream", item: first.item, revision: first.revision } ), "the first" );
        version = await versionOf( "CL041" );
        assert.deepEqual( [ version.conflicts, version.canSubmit, version.blockers ], [ 1, false, [ "conflict" ] ], "one left" );
        await answerOf( await resolve( "editor", { conflict: second.id, choose: "current", item: second.item, revision: second.revision } ), "the second" );
        version = await versionOf( "CL041" );
        assert.deepEqual( [ version.conflicts, version.canSubmit, version.blockers ], [ 0, true, [] ], "none left" );
        assert.equal( await offered(), true );
        const { release } = await answerOf( await post( "release-submit", "editor", { versions: [ made.version ], summary: SUMMARY } ), "submitted" );
        assert.equal( typeof release, "string" );
    } );

    describe( "the conflicts section, in Chromium", () => {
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
        } );
        after( async () => {
            if ( browser !== null ) {
                await browser.close();
            }
        } );

        // The Development screen with one spec's version open, signed in as the person, in English.
        const opened = async ( username, spec ) => {
            const context = await browser.newContext();
            const page = await context.newPage();
            const dialogs = [];
            page.on( "dialog", ( dialog ) => {
                dialogs.push( dialog.message() );
                dialog.dismiss().catch( () => {} );
            } );
            const session = await signIn( portal.url, username );
            await context.addCookies( session.cookie.split( "; " ).map( ( pair ) => ( { name: pair.slice( 0, pair.indexOf( "=" ) ), value: pair.slice( pair.indexOf( "=" ) + 1 ), url: portal.url } ) ) );
            await page.goto( new URL( "/language/en", portal.url ).href );
            await page.goto( new URL( "/app/development", portal.url ).href );
            await page.waitForSelector( `#ti-development-list button[data-spec="${ spec }"]` );
            await page.waitForLoadState( "networkidle" );
            await page.click( `#ti-development-list button[data-spec="${ spec }"]` );
            await page.waitForSelector( "#ti-development-conflicts li" );
            await page.waitForLoadState( "networkidle" );
            return { context, page, dialogs };
        };
        const posts = ( page, service ) => {
            const sent = [];
            page.on( "request", ( request ) => request.method() === "POST" && new URL( request.url() ).pathname === `/app/${ service }` && sent.push( request.postData() ) );
            return sent;
        };
        // Holds the service's answer until `release` is called, so that the screen can be read while the write is in flight.
        const hold = async ( page, service ) => {
            let arrive = null;
            let release = null;
            const arrived = new Promise( ( resolve ) => {
                arrive = resolve;
            } );
            const released = new Promise( ( resolve ) => {
                release = resolve;
            } );
            await page.route( ( url ) => url.pathname === `/app/${ service }`, async ( route ) => {
                const response = await route.fetch();
                arrive();
                await released;
                await route.fulfill( { response: response } ).catch( () => {} );
            } );
            return { arrived, release: () => release() };
        };
        const active = ( page ) => page.evaluate( () => document.activeElement && document.activeElement.id );
        // Focus is moved once the screen has drawn, a moment after the click: waited for, then asserted either way.
        const focused = async ( page, id, message ) => {
            await page.waitForFunction( ( wanted ) => document.activeElement && document.activeElement.id === wanted, id, { timeout: 5000 } ).catch( () => {} );
            assert.equal( await active( page ), id, message );
        };
        const disabled = ( page, selector ) => page.$eval( selector, ( element ) => element.disabled );
        const textOf = ( page, selector ) => page.$eval( selector, ( element ) => element.textContent.trim() );
        const buttonsOf = ( page ) => page.$$eval( "#ti-development-conflicts button", ( elements ) => elements.map( ( element ) => ( { id: element.id, name: element.getAttribute( "aria-label" ),
            text: element.textContent.trim() } ) ) );

        it( "shows each conflict's three values, settles one at a time holding every control meanwhile, and refreshes the count and the submit line", { timeout: 120000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const made = await data( ( db, store ) => conflicted( db, store, "CL042", { items: 2 } ) );
            const { context: browserContext, page, dialogs } = await opened( "editor", "CL042" );
            try {
                const sent = posts( page, "conflict-resolve" );
                assert.equal( ( await page.$$( "#ti-development-conflicts li.ti-development-conflict" ) ).length, 2 );
                const section = await textOf( page, "#ti-development-conflicts" );
                for ( const one of made.conflicts ) {
                    assert.ok( section.includes( one.key ), `the item is named by its key: ${ one.key }` );
                }
                // Each value labelled by its side, the field by its name.
                const heads = await page.$$eval( "#ti-development-conflicts thead th", ( elements ) => elements.map( ( element ) => element.textContent.trim() ) );
                assert.deepEqual( heads.slice( 0, 4 ), [ "Field", "Before the approved change", "The approved change", "Yours, now" ] );
                assert.match( section, /description/ );
                assert.match( section, /от разработката/ );
                assert.match( section, /A synthetic approved description/ );
                // Two choices per item, each named by its row; "combined" is not offered.
                const buttons = await buttonsOf( page );
                assert.equal( buttons.length, 4 );
                assert.equal( new Set( buttons.map( ( one ) => one.name ) ).size, 4, `each is named by its item: ${ buttons.map( ( one ) => one.name ).join( " | " ) }` );
                assert.ok( buttons.every( ( one ) => /^Keep (the approved|mine): entry:/.test( one.name ) ), buttons.map( ( one ) => one.name ).join( " | " ) );
                assert.ok( buttons.every( ( one ) => !/combin/i.test( `${ one.name } ${ one.text }` ) ) );
                assert.match( await textOf( page, "#ti-development-version" ), /Open conflicts with approved changes: 2/ );
                assert.match( await textOf( page, "#ti-development-submit" ), /open conflict/ );

                const [ first ] = buttons;
                const held = await hold( page, "conflict-resolve" );
                await page.click( `#${ first.id }` );
                await held.arrived;
                const controls = [ ...buttons.map( ( one ) => `#${ one.id }` ), "#ti-development-back", "#ti-development-add-bg", "#ti-development-add-category",
                    ...( await page.$$eval( "#ti-development-entries textarea, #ti-development-entries select, #ti-development-entries input", ( elements ) => elements.map( ( element ) => `#${ element.id }` ) ) ) ];
                for ( const selector of controls ) {
                    assert.equal( await disabled( page, selector ), true, `${ selector } while settling` );
                }
                await page.evaluate( `Alpine.$data( document.querySelector( '[x-data="tiStudioDevelopment"]' ) ).resolve( ${ JSON.stringify( made.conflicts[ 0 ].id ) }, "upstream" )` );
                held.release();
                await page.waitForFunction( () => document.querySelectorAll( "#ti-development-conflicts li.ti-development-conflict" ).length === 1 );
                assert.match( await textOf( page, "#ti-development-version" ), /Open conflicts with approved changes: 1/ );
                assert.match( await textOf( page, "#ti-development-status" ), /Kept the approved/ );
                // The next item took its place: focus is on it.
                await focused( page, `ti-development-conflict-${ made.conflicts[ 1 ].id }`, "on the next conflict" );
                assert.equal( sent.length, 1, "one request, however often it is pressed" );

                const [ , mine ] = await buttonsOf( page );
                assert.match( mine.name, /^Keep mine/ );
                await page.click( `#${ mine.id }` );
                await page.waitForSelector( "#ti-development-conflicts", { state: "detached" } );
                await page.waitForFunction( () => document.querySelector( "#ti-development-submit" ).textContent.includes( "can be submitted" ) );
                assert.match( await textOf( page, "#ti-development-version" ), /Open conflicts with approved changes: 0/ );
                await focused( page, "ti-development-version-title", "on the version's title, none being left" );
                assert.equal( sent.length, 2 );
                assert.deepEqual( dialogs, [] );
                assert.deepEqual( ( await conflictsOf( made.version ) ).conflicts, [] );
            } finally {
                await browserContext.close();
            }
        } );

        // The choice is settled and the version read again, but its conflicts cannot be: the section emptied by the failed read was announced
        // as "No conflicts are left" while one was (CodeRabbit on PR 11). None left is said only of a read that found none.
        it( "says the conflicts could not be read again, never that none are left, when the read after a choice fails", { timeout: 120000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const made = await data( ( db, store ) => conflicted( db, store, "CL049", { items: 2 } ) );
            const { context: browserContext, page } = await opened( "editor", "CL049" );
            try {
                await page.route( ( url ) => url.pathname === "/app/conflicts", ( route ) => route.fulfill( { status: 500, contentType: "application/json; charset=utf-8",
                    body: JSON.stringify( { isSuccessful: false, message: "failed", exception: { code: 5000, label: "system.exceptions.5000", httpCode: 500, data: {} } } ) } ) );
                const [ , mine ] = await buttonsOf( page );
                await page.click( `#${ mine.id }` );
                await page.waitForFunction( () => document.querySelector( "#ti-development-status" ).textContent.includes( "Kept yours" ) );
                const status = await textOf( page, "#ti-development-status" );
                assert.doesNotMatch( status, new RegExp( labelOf( "studio.development.conflicts-none-left" ).en ), status );
                assert.match( status, new RegExp( labelOf( "studio.development.conflicts-unread" ).en ), status );
                assert.match( await textOf( page, "#ti-development-version" ), /Open conflicts with approved changes: 1/, "the version still counts one" );
                assert.equal( ( await conflictsOf( made.version ) ).conflicts.length, 1, "one is left" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "settles nothing while the changelog has corrections not saved, and loses none of them", { timeout: 120000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            await data( ( db, store ) => conflicted( db, store, "CL043" ) );
            const { context: browserContext, page } = await opened( "editor", "CL043" );
            try {
                const buttons = await buttonsOf( page );
                assert.equal( await page.$( "#ti-development-conflicts-save-first" ), null, "nothing to save yet" );
                const textarea = await page.$eval( "#ti-development-entries textarea", ( element ) => element.id );
                await page.fill( `#${ textarea }`, "Синтетична поправка, още незаписана" );
                await page.waitForSelector( "#ti-development-conflicts-save-first" );
                for ( const one of buttons ) {
                    assert.equal( await disabled( page, `#${ one.id }` ), true, `${ one.name } with a correction not saved` );
                }
                assert.equal( await page.inputValue( `#${ textarea }` ), "Синтетична поправка, още незаписана", "the correction is kept" );
                await page.click( "#ti-development-discard" );
                await page.waitForSelector( "#ti-development-conflicts-save-first", { state: "detached" } );
                for ( const one of buttons ) {
                    assert.equal( await disabled( page, `#${ one.id }` ), false, `${ one.name } once nothing is left to save` );
                }
            } finally {
                await browserContext.close();
            }
        } );

        it( "shows a conflict that changed since it was drawn in its place, says so, and moves focus to it", { timeout: 120000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const made = await data( ( db, store ) => conflicted( db, store, "CL045" ) );
            const { context: browserContext, page } = await opened( "editor", "CL045" );
            try {
                assert.doesNotMatch( await textOf( page, "#ti-development-conflicts" ), /по-късно качване/ );
                await uploadedOver( "CL045" );
                const [ approved ] = await buttonsOf( page );
                await page.click( `#${ approved.id }` );
                await page.waitForFunction( () => document.querySelector( "#ti-development-status" ).textContent.includes( "changed after you opened it" ) );
                await focused( page, `ti-development-conflict-${ made.conflicts[ 0 ].id }`, "on the conflict, as it is now" );
                // Its newer state is what is shown: the person's value is the one the upload left.
                assert.match( await textOf( page, "#ti-development-conflicts" ), /по-късно качване/ );
                assert.equal( ( await conflictsOf( made.version ) ).conflicts.length, 1, "still open" );
                // Chosen again, now that the uploaded value is shown, it is settled.
                await page.click( `#${ ( await buttonsOf( page ) )[ 0 ].id }` );
                await page.waitForSelector( "#ti-development-conflicts", { state: "detached" } );
                assert.deepEqual( ( await conflictsOf( made.version ) ).conflicts, [] );
            } finally {
                await browserContext.close();
            }
        } );

        it( "shows a reader the conflicts, and no control to settle them", { timeout: 120000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            await data( ( db, store ) => conflicted( db, store, "CL046" ) );
            const { context: browserContext, page } = await opened( "reader", "CL046" );
            try {
                assert.deepEqual( await buttonsOf( page ), [] );
                assert.match( await textOf( page, "#ti-development-conflicts" ), /You can read these conflicts, not settle them/ );
                assert.match( await textOf( page, "#ti-development-conflicts" ), /description/ );
            } finally {
                await browserContext.close();
            }
        } );
    } );
} );
