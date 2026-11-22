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
 * History (design record §2, §4.1, §4.7): every version a workbook's notes name is kept, a version the portal does not
 * hold as a retired one with only its changelog.
 */

const { before, describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { migrateSchema } = require( "#schema" );
const { ensureSpec, findVersion, freezeVersion, loadItems, storeContent, storeVersion } = require( "#versions" );
const { memoryStore } = require( "#files" );
const { applyEdits } = require( "#editing" );
const { addChangelogEntry, compareNumbers, correctChangelog, dropChangelogEntry, editChangelogEntry, loadChangelog, loadEntries, loadEntryPage,
    restoreChangelogEntry, storeHistory } = require( "#changelog" );
const { eachDatabase, interleaved } = require( "./support/databases" );
const { ACTOR, BY_EDITOR, NOW, putUnderReview } = require( "./support/lifecycle" );
const { moduleVersion, rulesVersion } = require( "./support/models" );

const note = ( text, category, row ) => ( { category: category, text: text, source: { sheet: "Change Notes", row: row } } );
const change = ( version, stagingDate, productionDate, notes ) => ( { version: version, stagingDate: stagingDate, productionDate: productionDate, notes: notes,
    source: { sheet: "Change Notes", row: notes[ 0 ].source.row - 1 } } );

describe( "compareNumbers", () => {

    it( "compares dotted numbers part by part, as numbers", () => {
        assert.ok( compareNumbers( "1.5.10", "1.5.9" ) > 0 );
        assert.ok( compareNumbers( "1.10.0", "1.9.9" ) > 0 );
        assert.equal( compareNumbers( "1.5.1", "1.5.1" ), 0 );
        assert.ok( compareNumbers( "1.5", "1.5.1" ) < 0 );
    } );
} );

eachDatabase( "Changelog", ( db ) => {

    let production;
    before( async () => {
        await migrateSchema( db() );
        await ensureSpec( db(), "rules", "rules" );
        production = await storeVersion( db(), { spec: "rules", kind: "rules", number: "1.1.1", stage: "production", content: rulesVersion( [ "RL001" ] ) } );
    } );
    const history = [
        change( "1.0.9", "2025-01-10", "2025-02-01", [ note( "Добавено бизнес правило RL001", "non-breaking", 3 ) ] ),
        change( "1.0.10", null, null, [ note( "Коригирано RL001", "breaking", 5 ) ] ),
        change( "1.1.1", null, null, [ note( "Добавено RL095", "non-breaking", 7 ), note( "Отпаднал план", "dropped-plan", 8 ) ] )
    ];

    it( "keeps every version's notes, retiring the versions it does not have", async () => {
        assert.deepEqual( await storeHistory( db(), "rules", "rules", history ), { retired: 2, entries: 4 } );
        const log = await loadChangelog( db(), "rules" );
        assert.deepEqual( log.map( ( version ) => [ version.number, version.stage ] ), [ [ "1.1.1", "production" ], [ "1.0.10", "retired" ], [ "1.0.9", "retired" ] ] );
        assert.equal( log[ 0 ].version, production );
        assert.deepEqual( log[ 0 ].entries.map( ( entry ) => [ entry.category, entry.origin, entry.text_bg, entry.text_en ] ),
            [ [ "non-breaking", "imported", "Добавено RL095", null ], [ "dropped-plan", "imported", "Отпаднал план", null ] ] );
        assert.deepEqual( log[ 0 ].entries[ 0 ].source, { sheet: "Change Notes", row: 7 } );
    } );

    it( "changes nothing the second time", async () => {
        assert.deepEqual( await storeHistory( db(), "rules", "rules", history ), { retired: 0, entries: 0 } );
    } );

    // A retired version keeps only its changelog (design record §4.1); stored unfrozen, it took content (final review).
    it( "freezes a retired version it creates, so it never takes content", async () => {
        const retired = await findVersion( db(), "rules", { number: "1.0.9" } );
        assert.equal( retired.frozen, true );
        await assert.rejects( storeContent( db(), retired.id, rulesVersion( [ "RL001" ], "1.0.9" ), [] ), { name: "FrozenVersionError" } );
    } );

    it( "records a retired version's dates", async () => {
        const retired = await findVersion( db(), "rules", { number: "1.0.9" } );
        const rows = await db().all( "SELECT stage, entered_on FROM version_stages WHERE version_id = ?", [ retired.id ] );
        assert.deepEqual( Object.fromEntries( rows.map( ( row ) => [ row.stage, row.entered_on ] ) ),
            { retired: null, testing: "2025-01-10", production: "2025-02-01" } );
    } );

    it( "attaches the newest notes of a development workbook to its unnumbered version", async () => {
        const development = await storeVersion( db(), { spec: "rules", kind: "rules", number: null, stage: "development", content: rulesVersion( [ "RL001", "RL096" ], null ) } );
        await storeHistory( db(), "rules", "rules", [ change( "1.2.0", null, null, [ note( "Добавено RL096", "non-breaking", 9 ) ] ) ], { number: "1.2.0", version: development } );
        const log = await loadChangelog( db(), "rules" );
        assert.deepEqual( [ log[ 0 ].number, log[ 0 ].stage ], [ null, "development" ] );
        assert.deepEqual( log[ 0 ].entries.map( ( entry ) => entry.text_bg ), [ "Добавено RL096" ] );
        assert.equal( await findVersion( db(), "rules", { number: "1.2.0" } ), null );
    } );

    it( "keeps both blocks of a version the notes head twice", async () => {
        // Nomenclatures 1.5.33 heads 1.3.12 twice (its "versions-out-of-order" anomaly).
        await ensureSpec( db(), "nomenclatures", "nomenclatures" );
        const twice = [ change( "1.3.12", null, null, [ note( "Първи блок", "non-breaking", 20 ) ] ), change( "1.3.12", null, null, [ note( "Втори блок", "non-breaking", 30 ) ] ) ];
        assert.deepEqual( await storeHistory( db(), "nomenclatures", "nomenclatures", twice ), { retired: 1, entries: 2 } );
        assert.deepEqual( ( await loadChangelog( db(), "nomenclatures" ) )[ 0 ].entries.map( ( entry ) => entry.text_bg ), [ "Първи блок", "Втори блок" ] );
    } );
} );

// The studio's changelog screen saves what an editor corrected in one batch, each entry against the revision it was read
// at, and records who (plan 9b, HEL-48). Each test builds its own spec, so none leans on another's entries.
eachDatabase( "Changelog corrections", ( db ) => {

    const store = memoryStore();
    const LRN = "element:P001:contents/lrn#1|cardinality";
    const NEW_NOTE = { category: "non-breaking", textBg: "Ново", textEn: "New" };

    before( async () => migrateSchema( db() ) );

    // A development version over a production one, with a detected entry (lrn's cardinality) and two the editor wrote.
    const scenario = async ( spec ) => {
        await ensureSpec( db(), spec, "module" );
        const production = await storeVersion( db(), { spec: spec, kind: "module", number: "1.5.1", stage: "production", content: { ...moduleVersion(), spec: spec } } );
        const development = await storeVersion( db(), { spec: spec, kind: "module", number: null, stage: "development", content: { ...moduleVersion( null ), spec: spec },
            base: production } );
        const lrn = ( await loadItems( db(), development ) ).find( ( row ) => row.identity === "contents/lrn" );
        await applyEdits( db(), store, development, [ { op: "update", item: lrn.item_no, revision: lrn.revision, data: { ...JSON.parse( lrn.data ), cardinality: { min: 2, max: 2 } } } ],
            BY_EDITOR );
        const first = await addChangelogEntry( db(), development, { category: "breaking", textBg: "Първо", textEn: null } );
        const second = await addChangelogEntry( db(), development, { category: "breaking", textBg: "Второ", textEn: null } );
        const entries = await loadEntries( db(), development );
        return { development, detected: entries.find( ( entry ) => entry.difference_key === LRN ), first: entries.find( ( entry ) => entry.id === first ),
            second: entries.find( ( entry ) => entry.id === second ), lrn, production };
    };
    const byId = async ( version, id ) => ( await loadEntries( db(), version ) ).find( ( entry ) => entry.id === id );
    const logOf = ( version ) => db().all( "SELECT actor, at, edits FROM edit_log WHERE version_id = ? ORDER BY edit_no", [ version ] );

    it( "gives every entry a revision, raised by each write to it", async () => {
        const { development, detected, first } = await scenario( "c-revisions" );
        assert.deepEqual( [ detected.revision, first.revision ], [ 1, 1 ] );
        await editChangelogEntry( db(), first.id, { textBg: "Поправено" } );
        await dropChangelogEntry( db(), first.id );
        await restoreChangelogEntry( db(), first.id );
        assert.equal( ( await byId( development, first.id ) ).revision, 4 );
    } );

    it( "applies every correction in one batch and records who made them", async () => {
        const { development, detected, first, second } = await scenario( "c-batch" );
        const corrections = [ { entry: detected.id, revision: 1, category: "non-breaking", textBg: "Задължително" }, { entry: first.id, revision: 1, dropped: true },
            { entry: second.id, revision: 1, textEn: "Second" }, { add: NEW_NOTE } ];
        const logged = ( await logOf( development ) ).length;
        assert.equal( await correctChangelog( db(), development, corrections, BY_EDITOR ), undefined );
        const entries = await loadEntries( db(), development );
        assert.deepEqual( [ detected, first, second ].map( ( entry ) => entries.find( ( candidate ) => candidate.id === entry.id ).revision ), [ 2, 2, 2 ] );
        const corrected = entries.find( ( entry ) => entry.id === detected.id );
        assert.deepEqual( [ corrected.origin, corrected.category, corrected.text_bg ], [ "edited", "non-breaking", "Задължително" ] );
        assert.equal( entries.find( ( entry ) => entry.id === first.id ).dropped, true );
        assert.equal( entries.find( ( entry ) => entry.id === second.id ).text_en, "Second" );
        const added = entries[ entries.length - 1 ];
        assert.deepEqual( [ added.origin, added.text_bg, added.text_en, added.revision ], [ "editor", "Ново", "New", 1 ] );
        const rows = await logOf( development );
        const row = rows[ rows.length - 1 ];
        assert.deepEqual( [ rows.length, row.actor, row.at, JSON.parse( row.edits ) ], [ logged + 1, ACTOR, NOW.toISOString(), { changelog: corrections } ] );
    } );

    it( "refuses a correction made against an older revision, and writes nothing", async () => {
        const { development, first, second } = await scenario( "c-stale" );
        // Two editors read the entry at revision 1; the first saves.
        await correctChangelog( db(), development, [ { entry: first.id, revision: 1, textBg: "Първият редактор" } ], BY_EDITOR );
        const logged = ( await logOf( development ) ).length;
        await assert.rejects( correctChangelog( db(), development, [ { entry: second.id, revision: 1, textBg: "Друго" }, { entry: first.id, revision: 1, textBg: "Вторият редактор" },
            { add: NEW_NOTE } ], BY_EDITOR ), ( error ) => error.name === "StaleEntryError" && error.entry === first.id && error.revision === 1 );
        assert.equal( ( await byId( development, first.id ) ).text_bg, "Първият редактор" );
        assert.deepEqual( [ ( await byId( development, second.id ) ).text_bg, ( await byId( development, second.id ) ).revision ], [ "Второ", 1 ] );
        assert.equal( ( await loadEntries( db(), development ) ).some( ( entry ) => entry.text_bg === "Ново" ), false );
        assert.equal( ( await logOf( development ) ).length, logged );
    } );

    // The revision is checked inside the batch: another editor's save landing after the read and before the write is
    // still caught, which a check made before the batch would let through.
    it( "refuses a correction overtaken between its read and its write", async () => {
        const { development, first } = await scenario( "c-overtaken" );
        await assert.rejects( correctChangelog( interleaved( db(), () => correctChangelog( db(), development, [ { entry: first.id, revision: 1, textBg: "Първи" } ], BY_EDITOR ) ),
            development, [ { entry: first.id, revision: 1, textBg: "Втори" } ], BY_EDITOR ), { name: "StaleEntryError" } );
        assert.equal( ( await byId( development, first.id ) ).text_bg, "Първи" );
    } );

    it( "makes an open correction stale when a refresh after an upload changes the entry's values", async () => {
        const { development, detected, lrn } = await scenario( "c-refresh" );
        const row = ( await loadItems( db(), development ) ).find( ( candidate ) => candidate.item_no === lrn.item_no );
        await applyEdits( db(), store, development, [ { op: "update", item: row.item_no, revision: row.revision, data: { ...JSON.parse( row.data ), cardinality: { min: 2, max: 3 } } } ],
            BY_EDITOR );
        const refreshed = await byId( development, detected.id );
        assert.deepEqual( [ refreshed.revision, JSON.parse( refreshed.after_value ) ], [ 2, { min: 2, max: 3 } ] );
        await assert.rejects( correctChangelog( db(), development, [ { entry: detected.id, revision: 1, textBg: "Пояснение" } ], BY_EDITOR ), { name: "StaleEntryError", entry: detected.id } );
        await correctChangelog( db(), development, [ { entry: detected.id, revision: 2, textBg: "Пояснение" } ], BY_EDITOR );
    } );

    // An upload reverted the difference, and the refresh deleted the detected entry the editor had open: the studio must be told it
    // changed, not that it never existed.
    it( "refuses a correction of an entry a refresh deleted as stale, and writes nothing", async () => {
        const { development, detected, first, lrn } = await scenario( "c-deleted" );
        const row = ( await loadItems( db(), development ) ).find( ( candidate ) => candidate.item_no === lrn.item_no );
        await applyEdits( db(), store, development, [ { op: "update", item: row.item_no, revision: row.revision, data: { ...JSON.parse( row.data ), cardinality: { min: 1, max: 1 } } } ],
            BY_EDITOR );
        assert.equal( await byId( development, detected.id ), undefined );
        const logged = ( await logOf( development ) ).length;
        await assert.rejects( correctChangelog( db(), development, [ { entry: first.id, revision: 1, textBg: "Друго" }, { entry: detected.id, revision: 1, textBg: "Пояснение" } ], BY_EDITOR ),
            ( error ) => error.name === "StaleEntryError" && error.entry === detected.id && error.revision === 1 );
        assert.deepEqual( [ ( await byId( development, first.id ) ).text_bg, ( await logOf( development ) ).length ], [ "Първо", logged ] );
    } );

    it( "refuses an entry that is not in the version, a frozen version, and a version under review", async () => {
        const { development, first } = await scenario( "c-refused" );
        const other = await scenario( "c-refused-other" );
        await assert.rejects( correctChangelog( db(), development, [ { entry: other.first.id, revision: 1, textBg: "x" } ], BY_EDITOR ), { name: "RangeError" } );
                await assert.rejects( correctChangelog( db(), development, [ { entry: first.id, revision: 1, category: "huge" } ], BY_EDITOR ), { name: "TypeError" } );
        await assert.rejects( correctChangelog( db(), development, [ { entry: first.id, revision: 1, textBg: "x" } ], { actor: ACTOR } ), { name: "TypeError" } );
        await freezeVersion( db(), other.development );
        await assert.rejects( correctChangelog( db(), other.development, [ { entry: other.first.id, revision: 1, textBg: "x" } ], BY_EDITOR ), { name: "FrozenVersionError" } );
        await putUnderReview( db, development );
        await assert.rejects( correctChangelog( db(), development, [ { entry: first.id, revision: 1, textBg: "x" } ], BY_EDITOR ), { name: "UnderReviewError" } );
        await assert.rejects( correctChangelog( db(), development, [ { add: NEW_NOTE } ], BY_EDITOR ), { name: "UnderReviewError" } );
        assert.deepEqual( [ ( await byId( development, first.id ) ).text_bg, ( await logOf( development ) ).length ], [ "Първо", 1 ] );
    } );

    // The studio draws a long changelog a page at a time, in its published order, and counts what needs attention in all of it (plan 9b's
    // final review, I2).
    it( "gives a page of a version's changelog in order, with every entry's texts and flag", async () => {
        const { development, second } = await scenario( "c-page" );
        await addChangelogEntry( db(), development, { category: "non-breaking", textBg: "Трето", textEn: "Third" } );
        await db().run( "UPDATE changelog_entries SET flagged = 1 WHERE id = ?", [ second.id ] );
        const whole = await loadEntries( db(), development );
        assert.equal( whole.length, 4 );
        const first = await loadEntryPage( db(), development, { offset: 0, limit: 3 } );
        const rest = await loadEntryPage( db(), development, { offset: 3, limit: 3 } );
        assert.deepEqual( [ first.entries.length, rest.entries.length ], [ 3, 1 ] );
        assert.deepEqual( [ ...first.entries, ...rest.entries ], whole, "each entry as loadEntries gives it, in its order" );
        assert.deepEqual( first.marks, whole.map( ( entry ) => ( { textBg: entry.text_bg, textEn: entry.text_en, flagged: entry.flagged } ) ), "every entry's, whatever the page" );
        assert.deepEqual( first.marks.filter( ( mark ) => mark.flagged ).length, 1 );
        assert.deepEqual( ( await loadEntryPage( db(), development, { offset: 4, limit: 3 } ) ).entries, [] );
        for ( const page of [ null, { offset: -1, limit: 2 }, { offset: 0, limit: 0 }, { offset: 0.5, limit: 2 }, { offset: 0, limit: 3000000000 }, { offset: "1", limit: 2 } ] ) {
            await assert.rejects( loadEntryPage( db(), development, page ), { name: "TypeError" }, JSON.stringify( page ) );
        }
    } );
} );
