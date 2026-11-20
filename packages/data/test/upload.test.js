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
 * An upload is checked, then loaded (plan 9b, Task 4): the dry run writes nothing, and the load keeps what a file cannot
 * carry. The tests run in order on one list, CL011, whose columns sit where the download layout does not put them.
 */

const { before, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { readUpload } = require( "@health-dev-portal/importer/upload" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const { migrateSchema } = require( "#schema" );
const { ensureSpec, findVersion, loadVersion, storeVersion } = require( "#versions" );
const { memoryStore } = require( "#files" );
const { loadChangelog } = require( "#changelog" );
const { checkUpload, lastUpload, loadUpload, startDevelopment } = require( "#development" );
const { eachDatabase } = require( "./support/databases" );
const { BY_EDITOR, NOW, putUnderReview } = require( "./support/lifecycle" );
const { codeListVersion } = require( "./support/models" );

const FILE = Object.freeze( { name: "CL011.csv", size: 4321, sha256: "cd".repeat( 32 ) } );
const KEYS = [ "A00.1", "A00.2", "A00.3" ];

// The list as published: columns at 9 and 6, which the download writes straight after display_en, and everything an
// upload cannot carry set to something other than its default.
const published = ( id = "CL011" ) => {
    const content = codeListVersion( id, KEYS );
    Object.assign( content.list, { name: { bg: "Диагнози", en: "Diagnoses" }, status: "under-revision", dynamic: true, visibility: "internal", remark: "Само за преглед",
        notes: [ "Източник: тест" ], columns: [ { title: "A", column: 9 }, { title: "B", column: 6 } ] } );
    content.list.entries.forEach( ( entry, index ) => {
        entry.values = [ `a${ index }`, `b${ index }` ];
    } );
    return content;
};

// What a file read gives for a list: the content as the download writes it, read back by the real reader, in its worker.
const readCsv = ( content, spec = "CL011" ) => readUpload( Buffer.from( codeListCsv( content ) ), { spec: spec, kind: "code-list", fileName: `${ spec }.csv` } );

const COLUMNS = [ { title: "A", column: 9 }, { title: "B", column: 6 } ];
const NOTHING = { added: 0, changed: 0, removed: 0 };

const snapshot = async ( db ) => ( {
    specs: await db.all( "SELECT id, kind FROM specs ORDER BY id" ),
    versions: await db.all( "SELECT id, spec_id, stage, content_hash, next_item_no FROM versions ORDER BY id" ),
    items: ( await db.get( "SELECT COUNT( * ) AS n FROM items" ) ).n,
    log: ( await db.get( "SELECT COUNT( * ) AS n FROM edit_log" ) ).n,
    changelog: ( await db.get( "SELECT COUNT( * ) AS n FROM changelog_entries" ) ).n
} );

const entriesOf = async ( db, spec ) => ( await loadChangelog( db, spec ) )[ 0 ].entries;

eachDatabase( "Upload", ( db ) => {

    const store = memoryStore();
    let development;
    before( async () => {
        await migrateSchema( db() );
        await ensureSpec( db(), "CL011", "code-list" );
        await ensureSpec( db(), "e-prescription", "module" );
        await ensureSpec( db(), "nomenclatures", "nomenclatures" );
        await storeVersion( db(), { spec: "CL011", kind: "code-list", number: "1.5.33", stage: "production", content: published() } );
    } );

    it( "checkUpload counts what an upload would change against what a development version would copy, and writes nothing", async () => {
        const content = published();
        content.list.entries[ 0 ].description.bg = "Променено";
        content.list.entries = [ content.list.entries[ 0 ], content.list.entries[ 1 ], { ...content.list.entries[ 2 ], key: "A00.9" } ];
        const before = await snapshot( db() );
        const result = await checkUpload( db(), store, "CL011", await readCsv( content ) );
        assert.deepEqual( result.changes, { added: 1, changed: 1, removed: 1 } );
        assert.ok( Array.isArray( result.anomalies ) );
        assert.deepEqual( await snapshot( db() ), before );
        assert.equal( await findVersion( db(), "CL011", { stage: "development" } ), null );
    } );

    it( "checkUpload counts against an existing development version, and writes nothing", async () => {
        development = await startDevelopment( db(), store, "CL011" );
        const content = published();
        content.list.entries.pop();
        const before = await snapshot( db() );
        const result = await checkUpload( db(), store, "CL011", await readCsv( content ) );
        assert.deepEqual( result.changes, { added: 0, changed: 0, removed: 1 } );
        assert.deepEqual( await snapshot( db() ), before );
        assert.deepEqual( await entriesOf( db(), "CL011" ), [] );
    } );

    it( "loadUpload refuses an unknown spec, another kind, the nomenclatures workbook and a file that could not be read, and writes nothing", async () => {
        const before = await snapshot( db() );
        const list = await readCsv( published() );
        const module = { version: { kind: "module", spec: "e-prescription", version: null, messages: [], conditions: [], conditionBindings: [], blueprintBindings: [], dictionary: [] },
            anomalies: [], readBlocking: false };
        const refusals = [
            [ "unknown", "CL999", list ],
            [ "kind", "e-prescription", list ],
            [ "kind", "CL011", module ],
            [ "nomenclatures", "nomenclatures", list ],
            [ "blocked", "CL011", { ...list, readBlocking: true } ]
        ];
        for ( const [ reason, spec, read ] of refusals ) {
            await assert.rejects( loadUpload( db(), store, spec, read, { ...BY_EDITOR, file: FILE } ), { name: "UploadSpecError", reason: reason }, `load ${ reason } ${ spec }` );
            await assert.rejects( checkUpload( db(), store, spec, read ), { name: "UploadSpecError", reason: reason }, `check ${ reason } ${ spec }` );
        }
        assert.deepEqual( await snapshot( db() ), before );
    } );

    it( "loadUpload keeps a code list's status, visibility, remark and English name, and for a CSV its Bulgarian name and notes, from the development version", async () => {
        const content = published();
        content.list.entries[ 0 ].description.en = "Changed";
        await loadUpload( db(), store, "CL011", await readCsv( content ), { ...BY_EDITOR, file: FILE } );
        const { list } = ( await loadVersion( db(), development ) ).content;
        assert.deepEqual( [ list.status, list.dynamic, list.visibility, list.remark, list.name, list.notes ],
            [ "under-revision", true, "internal", "Само за преглед", { bg: "Диагнози", en: "Diagnoses" }, [ "Източник: тест" ] ] );
        assert.equal( list.entries[ 0 ].description.en, "Changed" );
    } );

    it( "loadUpload takes a workbook's Bulgarian name and notes, and still keeps what no file carries", async () => {
        const content = published();
        content.list.entries[ 0 ].description.en = "Changed";
        const carried = Object.fromEntries( Object.entries( content.list ).filter( ( [ field ] ) => ![ "status", "dynamic", "visibility", "remark" ].includes( field ) ) );
        const read = ( name, notes ) => ( { version: { ...content, list: { ...carried, name: { bg: name }, notes: notes } }, anomalies: [], readBlocking: false } );
        await loadUpload( db(), store, "CL011", read( "Нови диагнози", [ "Нова бележка" ] ), { ...BY_EDITOR, file: FILE } );
        const { list } = ( await loadVersion( db(), development ) ).content;
        assert.deepEqual( [ list.status, list.dynamic, list.visibility, list.remark, list.name, list.notes ],
            [ "under-revision", true, "internal", "Само за преглед", { bg: "Нови диагнози", en: "Diagnoses" }, [ "Нова бележка" ] ] );
        // Put back for the tests that follow.
        await loadUpload( db(), store, "CL011", read( "Диагнози", [ "Източник: тест" ] ), { ...BY_EDITOR, file: FILE } );
        assert.deepEqual( ( await loadVersion( db(), development ) ).content.list.name, { bg: "Диагнози", en: "Diagnoses" } );
    } );

    it( "loadUpload records the file's name, size and hash with its actor", async () => {
        const file = { name: "diagnoses.csv", size: 99, sha256: "ef".repeat( 32 ) };
        const at = new Date( "2026-11-21T07:30:00Z" );
        const content = published();
        content.list.entries[ 1 ].description.bg = "Друго";
        content.list.entries[ 0 ].description.en = "Changed";
        await loadUpload( db(), store, "CL011", await readCsv( content ), { actor: "uploader@example.test", now: at, file: file } );
        assert.deepEqual( await lastUpload( db(), development ), { actor: "uploader@example.test", at: at.toISOString(), file: file } );
        const rows = await db().all( "SELECT edits FROM edit_log WHERE version_id = ? ORDER BY edit_no DESC", [ development ] );
        assert.deepEqual( JSON.parse( rows[ 0 ].edits ), { upload: file } );
    } );

    // The list as the development version now holds it, apart from its columns: what the next tests upload.
    const current = () => {
        const content = published();
        content.list.entries[ 1 ].description.bg = "Друго";
        content.list.entries[ 0 ].description.en = "Changed";
        return content;
    };

    it( "matches a CSV's columns to the list's by title, so that a column's order in the file is not a change", async () => {
        const content = current();
        content.list.columns.reverse();
        content.list.entries.forEach( ( entry ) => entry.values.reverse() );
        const read = await readCsv( content );
        assert.deepEqual( read.version.list.columns, [ { title: "B" }, { title: "A" } ] );
        assert.deepEqual( ( await checkUpload( db(), store, "CL011", read ) ).changes, NOTHING );
        await loadUpload( db(), store, "CL011", read, { ...BY_EDITOR, file: FILE } );
        assert.deepEqual( ( await loadVersion( db(), development ) ).content.list.columns, COLUMNS );
    } );

    it( "gives a column the file adds the next position after the list's last, in the file's order", async () => {
        const content = current();
        content.list.columns.push( { title: "C", column: 1 }, { title: "D", column: 1 } );
        content.list.entries.forEach( ( entry, index ) => entry.values.push( `c${ index }`, `d${ index }` ) );
        await loadUpload( db(), store, "CL011", await readCsv( content ), { ...BY_EDITOR, file: FILE } );
        const { list } = ( await loadVersion( db(), development ) ).content;
        assert.deepEqual( list.columns, [ ...COLUMNS, { title: "C", column: 10 }, { title: "D", column: 11 } ] );
        assert.deepEqual( list.entries.map( ( entry ) => entry.values ), [ [ "a0", "b0", "c0", "d0" ], [ "a1", "b1", "c1", "d1" ], [ "a2", "b2", "c2", "d2" ] ] );
        // And a file without them takes them away again, so what follows starts from the published columns.
        await loadUpload( db(), store, "CL011", await readCsv( current() ), { ...BY_EDITOR, file: FILE } );
        assert.deepEqual( ( await loadVersion( db(), development ) ).content.list.columns, COLUMNS );
    } );

    it( "a downloaded list uploaded unchanged changes nothing", async () => {
        const read = await readCsv( ( await loadVersion( db(), development ) ).content );
        assert.deepEqual( ( await checkUpload( db(), store, "CL011", read ) ).changes, NOTHING );
        const before = await db().get( "SELECT content_hash, next_item_no FROM versions WHERE id = ?", [ development ] );
        const entries = await entriesOf( db(), "CL011" );
        await loadUpload( db(), store, "CL011", read, { ...BY_EDITOR, file: FILE } );
        assert.deepEqual( await db().get( "SELECT content_hash, next_item_no FROM versions WHERE id = ?", [ development ] ), before );
        assert.deepEqual( await entriesOf( db(), "CL011" ), entries );
    } );

    it( "loadUpload into a version under review is refused, and writes nothing", async () => {
        const release = await putUnderReview( db, development );
        const content = published();
        content.list.entries.pop();
        const before = await snapshot( db() );
        await assert.rejects( loadUpload( db(), store, "CL011", await readCsv( content ), { ...BY_EDITOR, file: FILE } ), { name: "UnderReviewError" } );
        assert.deepEqual( await snapshot( db() ), before );
        await db().run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release ] );
    } );

    it( "loadUpload starts a development version when there is none, from the version it copies", async () => {
        await ensureSpec( db(), "CL012", "code-list" );
        const content = published( "CL012" );
        await storeVersion( db(), { spec: "CL012", kind: "code-list", number: "1.5.33", stage: "production", content: content } );
        content.list.entries.pop();
        await loadUpload( db(), store, "CL012", await readCsv( content, "CL012" ), { ...BY_EDITOR, file: FILE } );
        const started = await findVersion( db(), "CL012", { stage: "development" } );
        assert.equal( started.base, ( await findVersion( db(), "CL012", { stage: "production" } ) ).id );
        const { list } = ( await loadVersion( db(), started.id ) ).content;
        assert.deepEqual( [ list.status, list.remark, list.entries.length, list.columns ], [ "under-revision", "Само за преглед", 2, COLUMNS ] );
        assert.deepEqual( await lastUpload( db(), started.id ), { actor: BY_EDITOR.actor, at: NOW.toISOString(), file: FILE } );
    } );
} );
