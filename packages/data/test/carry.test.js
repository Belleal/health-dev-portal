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
 * An approved change in implementation reaches the development version (design record §7.8, plan 6a decision 10): what
 * development has not touched takes the change, and what it has becomes a conflict for the editor. The tests run in
 * order on one spec.
 */

const { before, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { checkContent } = require( "@health-dev-portal/importer/check" );
const { migrateSchema } = require( "#schema" );
const { ensureSpec, loadItems, loadVersion, storeContent, storeVersion } = require( "#versions" );
const { memoryStore } = require( "#files" );
const { loadChangelog } = require( "#changelog" );
const { applyEdits } = require( "#editing" );
const { startDevelopment } = require( "#development" );
const { carryChange, findConflict, listConflicts, resolveConflict } = require( "#carry" );
const { eachDatabase } = require( "./support/databases" );
const { BY_EDITOR, NOW, putUnderReview } = require( "./support/lifecycle" );
const { moduleVersion } = require( "./support/models" );

const imported = ( number ) => checkContent( "module", moduleVersion( number ), { codeLists: [], rules: null, catalogue: null } ).content;

eachDatabase( "Carry", ( db ) => {

    const store = memoryStore();
    let implementation;
    let development;
    let beforeChange;
    let afterChange;
    const developmentContent = async () => ( await loadVersion( db(), development ) ).content;

    before( async () => {
        await migrateSchema( db() );
        await ensureSpec( db(), "e-prescription", "module" );
        implementation = await storeVersion( db(), { spec: "e-prescription", kind: "module", number: "1.6.0", stage: "implementation", content: imported( "1.6.0" ) } );
        development = await startDevelopment( db(), store, "e-prescription" );
        // Development edits contents/lrn's description.
        const lrn = ( await loadItems( db(), development ) ).find( ( row ) => row.identity === "contents/lrn" );
        await applyEdits( db(), store, development, [ { op: "update", item: lrn.item_no, revision: lrn.revision,
            data: { ...JSON.parse( lrn.data ), description: { bg: "редактирано", en: null } } } ], BY_EDITOR );
        // The approved change in implementation: contents/lrn's maxLength, and contents/dose's name.
        beforeChange = ( await loadVersion( db(), implementation ) ).content;
        afterChange = structuredClone( beforeChange );
        afterChange.messages[ 0 ].elements[ 0 ].children[ 0 ].constraint = { raw: "max=50, chars=an", maxLength: 50, charset: "an" };
        afterChange.messages[ 0 ].elements[ 0 ].children[ 1 ].name = { bg: "Доза", en: "Dose" };
        await storeContent( db(), implementation, afterChange, [] );
    } );

    it( "applies a change the development version has not touched, and records a conflict where it has", async () => {
        const result = await carryChange( db(), store, "e-prescription", beforeChange, afterChange, implementation );
        assert.deepEqual( result, { applied: 1, conflicts: 1 } );
        const [ conflict ] = await listConflicts( db(), development );
        assert.equal( conflict.key, "element:P001:contents/lrn#1" );
        assert.deepEqual( [ conflict.base.constraint.maxLength, conflict.upstream.constraint.maxLength, conflict.current.description.bg ], [ 36, 50, "редактирано" ] );
        assert.deepEqual( ( await developmentContent() ).messages[ 0 ].elements[ 0 ].children[ 1 ].name, afterChange.messages[ 0 ].elements[ 0 ].children[ 1 ].name );
        // The development item is untouched: still its own description and the old maxLength.
        const lrn = ( await developmentContent() ).messages[ 0 ].elements[ 0 ].children[ 0 ];
        assert.deepEqual( [ lrn.description.bg, lrn.constraint.maxLength ], [ "редактирано", 36 ] );
    } );

    it( "adds nothing to the development changelog for an applied change, since its base now holds it", async () => {
        const keys = ( await loadChangelog( db(), "e-prescription" ) )[ 0 ].entries.map( ( e ) => e.difference_key );
        assert.ok( !keys.includes( "element:P001:contents/dose@value#1|name" ) );
    } );

    it( "carries an added and a removed element, and keeps one conflict per item", async () => {
        const next = structuredClone( afterChange );
        const contents = next.messages[ 0 ].elements[ 0 ];
        contents.children.splice( 3, 1 );
        contents.children.push( { ...contents.children[ 2 ], identity: "contents/added@value", source: null, children: [] } );
        contents.children[ 0 ].constraint = { raw: "max=60, chars=an", maxLength: 60, charset: "an" };
        await storeContent( db(), implementation, next, [] );
        assert.deepEqual( await carryChange( db(), store, "e-prescription", afterChange, next, implementation ), { applied: 2, conflicts: 1 } );
        const children = ( await developmentContent() ).messages[ 0 ].elements[ 0 ].children.map( ( child ) => child.identity );
        assert.deepEqual( children, [ "contents/lrn", "contents/dose@value", "contents/note@value", "contents/added@value" ] );
        const conflicts = await listConflicts( db(), development );
        assert.deepEqual( conflicts.map( ( conflict ) => [ conflict.key, conflict.upstream.constraint.maxLength ] ), [ [ "element:P001:contents/lrn#1", 60 ] ] );
        afterChange = next;
    } );

    // Applied against the revision at the moment of resolving, a choice made on what the editor saw overwrote an edit made
    // since, unseen (final review, I6).
    it( "refuses a choice made on an item that has changed since, and keeps the conflict", async () => {
        const [ conflict ] = await listConflicts( db(), development );
        const lrn = ( await loadItems( db(), development ) ).find( ( row ) => row.identity === "contents/lrn" );
        assert.equal( conflict.revision, lrn.revision );
        await applyEdits( db(), store, development, [ { op: "update", item: lrn.item_no, revision: lrn.revision,
            data: { ...JSON.parse( lrn.data ), description: { bg: "още едно", en: null } } } ], BY_EDITOR );
        await assert.rejects( resolveConflict( db(), store, conflict.id, { choose: "upstream", item: conflict.item, revision: conflict.revision, ...BY_EDITOR } ), { name: "EditConflictError" } );
        assert.equal( ( await developmentContent() ).messages[ 0 ].elements[ 0 ].children[ 0 ].description.bg, "още едно" );
        assert.equal( ( await listConflicts( db(), development ) ).length, 1 );
    } );

    it( "resolves a conflict by the editor's choice", async () => {
        const [ conflict ] = await listConflicts( db(), development );
        await resolveConflict( db(), store, conflict.id, { choose: "upstream", item: conflict.item, revision: conflict.revision, ...BY_EDITOR } );
        assert.equal( ( await developmentContent() ).messages[ 0 ].elements[ 0 ].children[ 0 ].constraint.maxLength, 60 );
        assert.deepEqual( await listConflicts( db(), development ), [] );
    } );

    // Placed at its index upstream, an item came in among development's own, and its changelog showed a move nobody made
    // (final review, I5).
    it( "places a carried item after the one it follows upstream, among development's own", async () => {
        await ensureSpec( db(), "e-anchor", "module" );
        const upstream = await storeVersion( db(), { spec: "e-anchor", kind: "module", number: "1.0.0", stage: "implementation",
            content: { ...imported( "1.0.0" ), spec: "e-anchor" } } );
        const own = await startDevelopment( db(), store, "e-anchor" );
        const contents = ( await loadItems( db(), own ) ).find( ( row ) => row.identity === "contents" );
        const field = ( identity ) => ( { ...afterChange.messages[ 0 ].elements[ 0 ].children[ 2 ], identity: identity, source: null, children: undefined } );
        await applyEdits( db(), store, own, [ { op: "insert", kind: "element", parent: contents.item_no, position: 0, data: field( "contents/x@value" ) },
            { op: "insert", kind: "element", parent: contents.item_no, position: 1, data: field( "contents/y@value" ) } ], BY_EDITOR );
        const was = ( await loadVersion( db(), upstream ) ).content;
        const now = structuredClone( was );
        now.messages[ 0 ].elements[ 0 ].children.splice( 1, 0, { ...field( "contents/new@value" ), children: [] } );
        await storeContent( db(), upstream, now, [] );
        await carryChange( db(), store, "e-anchor", was, now, upstream );
        const order = ( await loadVersion( db(), own ) ).content.messages[ 0 ].elements[ 0 ].children.map( ( child ) => child.identity );
        assert.deepEqual( order.slice( 0, 5 ), [ "contents/x@value", "contents/y@value", "contents/lrn", "contents/new@value", "contents/dose@value" ] );
        const keys = ( await loadChangelog( db(), "e-anchor" ) )[ 0 ].entries.map( ( entry ) => entry.difference_key );
        assert.ok( !keys.some( ( key ) => key.endsWith( "|moved" ) ), keys.join( ", " ) );
    } );

    it( "does nothing for a spec without a development version", async () => {
        await ensureSpec( db(), "e-referral", "module" );
        assert.deepEqual( await carryChange( db(), store, "e-referral", afterChange, afterChange, implementation ), { applied: 0, conflicts: 0 } );
    } );

    // A conflict of a spec of its own, as the first test here makes one: development edited lrn's description, upstream
    // changed its maximum length.
    const conflicted = async ( spec ) => {
        await ensureSpec( db(), spec, "module" );
        const upstream = await storeVersion( db(), { spec: spec, kind: "module", number: "1.6.0", stage: "implementation", content: { ...imported( "1.6.0" ), spec: spec } } );
        const own = await startDevelopment( db(), store, spec );
        const lrn = ( await loadItems( db(), own ) ).find( ( row ) => row.identity === "contents/lrn" );
        await applyEdits( db(), store, own, [ { op: "update", item: lrn.item_no, revision: lrn.revision,
            data: { ...JSON.parse( lrn.data ), description: { bg: "редактирано", en: null } } } ], BY_EDITOR );
        const was = ( await loadVersion( db(), upstream ) ).content;
        const now = structuredClone( was );
        now.messages[ 0 ].elements[ 0 ].children[ 0 ].constraint = { raw: "max=50, chars=an", maxLength: 50, charset: "an" };
        await storeContent( db(), upstream, now, [] );
        await carryChange( db(), store, spec, was, now, upstream );
        const [ conflict ] = await listConflicts( db(), own );
        return { own, conflict };
    };
    const logOf = ( version ) => db().all( "SELECT actor, at, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no", [ version ] );

    it( "resolves a conflict by keeping the current side, and records who did", async () => {
        const { own, conflict } = await conflicted( "e-kept" );
        const logged = ( await logOf( own ) ).length;
        await resolveConflict( db(), store, conflict.id, { choose: "current", actor: "editor-two@example.test", now: NOW } );
        assert.deepEqual( await listConflicts( db(), own ), [] );
        const rows = await logOf( own );
        assert.equal( rows.length, logged + 1 );
        const last = rows[ rows.length - 1 ];
        assert.deepEqual( [ last.actor, last.at, JSON.parse( last.edits ) ], [ "editor-two@example.test", NOW.toISOString(), { conflict: conflict.key, kept: "current" } ] );
        assert.equal( ( await loadVersion( db(), own ) ).content.messages[ 0 ].elements[ 0 ].children[ 0 ].description.bg, "редактирано" );
    } );

    it( "resolves a conflict by taking the upstream side, as an edit that names who did", async () => {
        const { own, conflict } = await conflicted( "e-taken" );
        const logged = ( await logOf( own ) ).length;
        // Another actor than the fixture's own edit: the fixture's row, last when the choice writes none, named BY_EDITOR's actor too.
        await resolveConflict( db(), store, conflict.id, { choose: "upstream", item: conflict.item, revision: conflict.revision, actor: "editor-four@example.test", now: NOW } );
        const rows = await logOf( own );
        assert.deepEqual( [ rows.length, rows[ rows.length - 1 ].actor ], [ logged + 1, "editor-four@example.test" ] );
        assert.equal( ( await loadVersion( db(), own ) ).content.messages[ 0 ].elements[ 0 ].children[ 0 ].constraint.maxLength, 50 );
    } );

    it( "refuses to resolve a conflict of a version under review, and keeps it", async () => {
        const { own, conflict } = await conflicted( "e-reviewed" );
        await putUnderReview( db, own );
        const logged = ( await logOf( own ) ).length;
        for ( const choice of [ { choose: "current" }, { choose: "upstream", item: conflict.item, revision: conflict.revision } ] ) {
            await assert.rejects( resolveConflict( db(), store, conflict.id, { ...choice, ...BY_EDITOR } ), { name: "UnderReviewError" }, choice.choose );
        }
        assert.equal( ( await listConflicts( db(), own ) ).length, 1 );
        assert.equal( ( await logOf( own ) ).length, logged );
    } );

    // Upstream removed an item that development edited and then removed too: the choice changes no item, and is still someone's.
    it( "records who took the upstream side of a removal development has made as well", async () => {
        await ensureSpec( db(), "e-both-removed", "module" );
        const spec = "e-both-removed";
        const upstream = await storeVersion( db(), { spec: spec, kind: "module", number: "1.6.0", stage: "implementation", content: { ...imported( "1.6.0" ), spec: spec } } );
        const own = await startDevelopment( db(), store, spec );
        const lrn = ( await loadItems( db(), own ) ).find( ( row ) => row.identity === "contents/lrn" );
        await applyEdits( db(), store, own, [ { op: "update", item: lrn.item_no, revision: lrn.revision, data: { ...JSON.parse( lrn.data ), description: { bg: "редактирано", en: null } } } ], BY_EDITOR );
        const was = ( await loadVersion( db(), upstream ) ).content;
        const now = structuredClone( was );
        now.messages[ 0 ].elements[ 0 ].children.splice( 0, 1 );
        await storeContent( db(), upstream, now, [] );
        await carryChange( db(), store, spec, was, now, upstream );
        const edited = ( await loadItems( db(), own ) ).find( ( row ) => row.identity === "contents/lrn" );
        await applyEdits( db(), store, own, [ { op: "remove", item: edited.item_no, revision: edited.revision } ], BY_EDITOR );
        const [ conflict ] = await listConflicts( db(), own );
        assert.equal( conflict.revision, null );
        const logged = ( await logOf( own ) ).length;
        await resolveConflict( db(), store, conflict.id, { choose: "upstream", item: null, revision: null, actor: "editor-three@example.test", now: NOW } );
        assert.deepEqual( await listConflicts( db(), own ), [] );
        const rows = await logOf( own );
        const last = rows[ rows.length - 1 ];
        assert.deepEqual( [ rows.length, last.actor, last.at, JSON.parse( last.edits ) ], [ logged + 1, "editor-three@example.test", NOW.toISOString(), { conflict: conflict.key, kept: "upstream" } ] );
    } );

    it( "refuses to resolve a conflict that is gone, writing no log row", async () => {
        const { own, conflict } = await conflicted( "e-gone" );
        await resolveConflict( db(), store, conflict.id, { choose: "current", ...BY_EDITOR } );
        const logged = ( await logOf( own ) ).length;
        await assert.rejects( resolveConflict( db(), store, conflict.id, { choose: "current", ...BY_EDITOR } ), { name: "RangeError" } );
        assert.equal( ( await logOf( own ) ).length, logged );
    } );

    it( "refuses \"combined\" until the editing screens exist", async () => {
        const { own, conflict } = await conflicted( "e-combined" );
        await assert.rejects( resolveConflict( db(), store, conflict.id, { choose: "combined", data: { description: { bg: "x", en: null } }, revision: conflict.revision, ...BY_EDITOR } ),
            { name: "TypeError" } );
        assert.equal( ( await listConflicts( db(), own ) ).length, 1 );
    } );

    // Another editor keeps their own side between this choice's read and its write. The approved side's edit went in a batch of its own
    // and only the conflict's delete was refused after it, so the item held the approved side under a log row saying the other side was
    // kept, and the person who chose it was told it was settled already (Task 9's review, I2). The other choice is made deterministically,
    // just before the first batch that writes the item.
    it( "writes nothing for the approved side when the conflict is settled the other way just before its write", async () => {
        const { own, conflict } = await conflicted( "e-raced" );
        const lrnOf = async () => ( await loadItems( db(), own ) ).find( ( row ) => row.identity === "contents/lrn" );
        const before = await lrnOf();
        const mine = async () => ( await logOf( own ) ).filter( ( row ) => row.actor === BY_EDITOR.actor ).length;
        const logged = await mine();
        let fired = false;
        const racing = new Proxy( db(), { get: ( target, name ) => {
            if ( name !== "batch" ) {
                return typeof target[ name ] === "function" ? target[ name ].bind( target ) : target[ name ];
            }
            return async ( statements ) => {
                if ( !fired && statements.some( ( one ) => /^(INSERT INTO|DELETE FROM) items\b/.test( one.sql ) ) ) {
                    fired = true;
                    await resolveConflict( db(), store, conflict.id, { choose: "current", actor: "editor-two@example.test", now: NOW } );
                }
                return target.batch( statements );
            };
        } } );
        await assert.rejects( resolveConflict( racing, store, conflict.id, { choose: "upstream", item: conflict.item, revision: conflict.revision, ...BY_EDITOR } ),
            ( error ) => error instanceof RangeError && /^There is no conflict /.test( error.message ) );
        assert.ok( fired, "the other choice landed first" );
        const after = await lrnOf();
        assert.deepEqual( [ after.data, after.revision ], [ before.data, before.revision ], "the item is as it was" );
        assert.equal( await mine(), logged, "no edit-log row for the refused choice" );
        const rows = await logOf( own );
        assert.deepEqual( JSON.parse( rows[ rows.length - 1 ].edits ), { conflict: conflict.key, kept: "current" }, "the last row is the other editor's" );
        assert.deepEqual( await listConflicts( db(), own ), [] );
    } );

    it( "refuses the approved side named by the item's revision alone, or by a number for an item development lacks", async () => {
        const { own, conflict } = await conflicted( "e-unnamed" );
        assert.equal( typeof conflict.item, "number", "listConflicts names the item" );
        for ( const seen of [ { revision: conflict.revision }, { item: null, revision: conflict.revision }, { item: conflict.item, revision: null } ] ) {
            await assert.rejects( resolveConflict( db(), store, conflict.id, { choose: "upstream", ...seen, ...BY_EDITOR } ), { name: "TypeError" }, JSON.stringify( seen ) );
        }
        assert.equal( ( await listConflicts( db(), own ) ).length, 1 );
    } );

    const lrnRows = async ( version ) =>( await loadItems( db(), version ) ).filter( ( row ) => row.identity === "contents/lrn" );
    // Another editor puts contents/lrn back where development lacks it, with a description of their own: an item the choice was not made on.
    const putBack = async ( version, position ) => {
        const contents = ( await loadItems( db(), version ) ).find( ( row ) => row.identity === "contents" );
        const model = imported( "1.6.0" ).messages[ 0 ].elements[ 0 ].children[ 0 ];
        const data = Object.fromEntries( Object.entries( model ).filter( ( [ field ] ) => field !== "children" ) );
        await applyEdits( db(), store, version, [ { op: "insert", kind: "element", parent: contents.item_no, position: position,
            data: { ...data, description: { bg: "чуждо", en: null } } } ], { actor: "editor-two@example.test", now: NOW } );
    };
    // A database whose first batch matching `pattern` lets `first` land just before it, as another editor's write would.
    const racingBefore = ( pattern, first ) => {
        const state = { fired: false };
        state.db = new Proxy( db(), { get: ( target, name ) => {
            if ( name !== "batch" ) {
                return typeof target[ name ] === "function" ? target[ name ].bind( target ) : target[ name ];
            }
            return async ( statements ) => {
                if ( !state.fired && statements.some( ( one ) => pattern.test( one.sql ) ) ) {
                    state.fired = true;
                    await first();
                }
                return target.batch( statements );
            };
        } } );
        return state;
    };

    // A choice named its item by key and revision only. Removed and put back under the same key, then edited to the same revision, another
    // item matched both, and the approved side was written over data the editor never saw (CodeRabbit on PR 11, carry.js:327).
    it( "refuses the approved side when another item has taken the key, at the revision the editor saw", async () => {
        const { own, conflict } = await conflicted( "e-renumbered" );
        const [ lrn ] = await lrnRows( own );
        await applyEdits( db(), store, own, [ { op: "remove", item: lrn.item_no, revision: lrn.revision } ], BY_EDITOR );
        await putBack( own, lrn.position_no );
        for ( let [ again ] = await lrnRows( own ); again.revision < conflict.revision; [ again ] = await lrnRows( own ) ) {
            await applyEdits( db(), store, own, [ { op: "update", item: again.item_no, revision: again.revision, data: JSON.parse( again.data ) } ], BY_EDITOR );
        }
        const [ taken ] = await lrnRows( own );
        assert.deepEqual( [ taken.item_no !== lrn.item_no, taken.revision ], [ true, conflict.revision ], "another item, at the revision the choice names" );
        await assert.rejects( resolveConflict( db(), store, conflict.id, { choose: "upstream", revision: conflict.revision, item: conflict.item, ...BY_EDITOR } ),
            { name: "EditConflictError" } );
        const [ after ] = await lrnRows( own );
        assert.deepEqual( [ after.item_no, after.revision, JSON.parse( after.data ).description.bg ], [ taken.item_no, taken.revision, "чуждо" ], "the other item is as it was" );
        assert.equal( ( await listConflicts( db(), own ) ).length, 1, "the conflict stays" );
    } );

    // Development removed the item and upstream changed it: the approved side puts it back. Put back by another editor between the choice's read
    // and its write, the edit's retry inserted it a second time, under the same key, and settled the conflict (CodeRabbit on PR 11, carry.js:332).
    it( "refuses to put the approved item back when another editor has put one back since", async () => {
        const spec = "e-put-back";
        await ensureSpec( db(), spec, "module" );
        const upstream = await storeVersion( db(), { spec: spec, kind: "module", number: "1.6.0", stage: "implementation", content: { ...imported( "1.6.0" ), spec: spec } } );
        const own = await startDevelopment( db(), store, spec );
        const [ lrn ] = await lrnRows( own );
        await applyEdits( db(), store, own, [ { op: "remove", item: lrn.item_no, revision: lrn.revision } ], BY_EDITOR );
        const was = ( await loadVersion( db(), upstream ) ).content;
        const now = structuredClone( was );
        now.messages[ 0 ].elements[ 0 ].children[ 0 ].constraint = { raw: "max=50, chars=an", maxLength: 50, charset: "an" };
        await storeContent( db(), upstream, now, [] );
        await carryChange( db(), store, spec, was, now, upstream );
        const [ conflict ] = await listConflicts( db(), own );
        assert.deepEqual( [ conflict.revision, conflict.now ], [ null, null ], "development lacks the item" );
        const race = racingBefore( /^INSERT INTO items\b/, () => putBack( own, 0 ) );
        await assert.rejects( resolveConflict( race.db, store, conflict.id, { choose: "upstream", revision: null, item: null, ...BY_EDITOR } ), { name: "EditConflictError" } );
        assert.ok( race.fired, "the other editor's item landed first" );
        const rows = await lrnRows( own );
        assert.deepEqual( rows.map( ( row ) => JSON.parse( row.data ).description.bg ), [ "чуждо" ], "one item under the key, the other editor's" );
        assert.equal( ( await listConflicts( db(), own ) ).length, 1, "the conflict stays" );
    } );

    // Upstream removed the item and so had development: the approved side changes nothing, and only settles the conflict. Put back by another
    // editor between the choice's read and its write, the item stayed while the log said the removal was kept (CodeRabbit on PR 11, carry.js:349).
    it( "refuses to settle a removal on the approved side when another editor has put the item back since", async () => {
        const spec = "e-removal-raced";
        await ensureSpec( db(), spec, "module" );
        const upstream = await storeVersion( db(), { spec: spec, kind: "module", number: "1.6.0", stage: "implementation", content: { ...imported( "1.6.0" ), spec: spec } } );
        const own = await startDevelopment( db(), store, spec );
        const [ lrn ] = await lrnRows( own );
        await applyEdits( db(), store, own, [ { op: "update", item: lrn.item_no, revision: lrn.revision, data: { ...JSON.parse( lrn.data ), description: { bg: "редактирано", en: null } } } ], BY_EDITOR );
        const was = ( await loadVersion( db(), upstream ) ).content;
        const now = structuredClone( was );
        now.messages[ 0 ].elements[ 0 ].children.splice( 0, 1 );
        await storeContent( db(), upstream, now, [] );
        await carryChange( db(), store, spec, was, now, upstream );
        const [ edited ] = await lrnRows( own );
        await applyEdits( db(), store, own, [ { op: "remove", item: edited.item_no, revision: edited.revision } ], BY_EDITOR );
        const [ conflict ] = await listConflicts( db(), own );
        assert.equal( conflict.revision, null, "development lacks the item" );
        const mine = async () => ( await logOf( own ) ).filter( ( row ) => row.actor === BY_EDITOR.actor ).length;
        const logged = await mine();
        const race = racingBefore( /^DELETE FROM conflicts\b/, () => putBack( own, 0 ) );
        await assert.rejects( resolveConflict( race.db, store, conflict.id, { choose: "upstream", revision: null, item: null, ...BY_EDITOR } ), { name: "EditConflictError" } );
        assert.ok( race.fired, "the other editor's item landed first" );
        assert.equal( ( await lrnRows( own ) ).length, 1, "the item put back stays" );
        assert.equal( await mine(), logged, "no edit-log row says the removal was kept" );
        assert.equal( ( await listConflicts( db(), own ) ).length, 1, "the conflict stays" );
    } );

    // `current` is development's item when the change came, and is never updated; both choices act on the item as it is now, whose
    // revision a choice names. Shown `current` beside that revision, a screen offered a value neither choice acted on, and the approved
    // side then overwrote an upload unseen (Task 9's review, I1).
    it( "lists each conflict with the development item as it is now, beside its data when the change came", async () => {
        const { own, conflict } = await conflicted( "e-now" );
        assert.deepEqual( conflict.now, conflict.current, "nothing has changed it since" );
        const lrn = ( await loadItems( db(), own ) ).find( ( row ) => row.identity === "contents/lrn" );
        await applyEdits( db(), store, own, [ { op: "update", item: lrn.item_no, revision: lrn.revision,
            data: { ...JSON.parse( lrn.data ), description: { bg: "по-късно", en: null } } } ], BY_EDITOR );
        const [ again ] = await listConflicts( db(), own );
        assert.deepEqual( [ again.current.description.bg, again.now.description.bg, again.revision ], [ "редактирано", "по-късно", lrn.revision + 1 ] );
    } );

    // The studio holds a conflict's ID only, and must know its spec before it decides who may settle it (plan 9b, Task 9).
    it( "finds a conflict's version and spec by its ID, and nothing once it is settled", async () => {
        const { own, conflict } = await conflicted( "e-found" );
        assert.deepEqual( await findConflict( db(), conflict.id ), { id: conflict.id, version: own, spec: "e-found", key: conflict.key } );
        await resolveConflict( db(), store, conflict.id, { choose: "current", ...BY_EDITOR } );
        assert.equal( await findConflict( db(), conflict.id ), null );
        assert.equal( await findConflict( db(), "no-such-conflict" ), null );
    } );
} );
