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
 * Reading an upload (plan 9b, Task 3; design record §10.1): in a worker, under size, inflation, time and memory limits;
 * the file's format, encoding and spec checked before it is read; nothing in it ever run or fetched. Every file here is
 * synthetic, written by exceljs or by hand; the real workbooks are read in the last block, when fetched.
 */

const { describe, it, before, after } = require( "node:test" );
const assert = require( "node:assert/strict" );
const fs = require( "node:fs" );
const http = require( "node:http" );
const os = require( "node:os" );
const path = require( "node:path" );
const ExcelJS = require( "exceljs" );
const JSZip = require( "jszip" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const { DEFAULT_LIMITS, MAX_KEY_BYTES, REFUSAL, UploadRefusedError, readUpload } = require( "#read-upload" );
const { streamSheets } = require( "#stream-reader" );
const { readCodeListSheet } = require( "#code-list-sheet" );
const { declaredSizes, withLyingSize } = require( "./support/archives" );
const { moduleSheets, nomenclatureSheets, prescriptionRows, rulesSheets } = require( "./support/fixtures" );
const { element, messageSheet, row, sheet } = require( "./support/raw-builders" );
const { writeWorkbook } = require( "./support/xlsx-builder" );

const workbookBytes = async ( sheets ) => fs.readFileSync( await writeWorkbook( sheets ) );

// The same workbook, changed through exceljs where the raw builders cannot reach: a formula, say.
const decorated = async ( sheets, decorate ) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile( await writeWorkbook( sheets ) );
    decorate( workbook );
    return Buffer.from( await workbook.xlsx.writeBuffer() );
};

const LIST_HEADER = [ "Key", "Description BG", "Description EN", "Display value BG", "Display value EN", "NHIF Code", "Since", "Valid Until" ];
// A code list's sheet as the template lays one out: title, header, entries.
const listSheet = ( id, entries, { title = `${ id } - Пол`, header = LIST_HEADER } = {} ) => sheet( id, [
    ...( title ? [ row( 1, [ title ] ) ] : [] ), row( 2, [ "Източник: тест" ] ), row( 4, header ), ...entries.map( ( values, index ) => row( 5 + index, values ) ) ] );
const ENTRIES = [ [ "1", "Мъж", "Male", "Мъж", "Male", "M", "v1.5.0" ], [ "2", "Жена", "Female", "Жена", "Female", "F", "v1.5.0" ] ];

const CSV_HEADER = "key,description_bg,description_en,display_bg,display_en,NHIF Code,since,valid_until\r\n";

const refusedFor = ( reason ) => ( error ) => {
    assert.ok( error instanceof UploadRefusedError, `${ error && error.name }: ${ error && error.message }` );
    assert.equal( error.reason, reason );
    return true;
};
const types = ( anomalies ) => anomalies.map( ( anomaly ) => anomaly.type );
// Refused by the worker's own scan for a DTD, whose cause names the part, and not by a parser further on: saxes refuses an entity it was
// not given too, and a test that took any `format` could not tell the two apart (plan 9b's final review).
const declaresDoctype = ( part ) => ( error ) => refusedFor( REFUSAL.FORMAT )( error ) && error.cause !== undefined && error.cause.message === `${ part } declares a DOCTYPE.`;

// A server the tests point external entities and formulas at: a request reaching it would mean something was fetched.
const listener = () => {
    const server = http.createServer( ( request, response ) => {
        server.hits++;
        response.end( "FETCHED" );
    } );
    server.hits = 0;
    return server;
};

describe( "readUpload", { concurrency: true }, () => {

    it( "reads a module's workbook, the rules' and a one-sheet code list, with nothing blocking", async () => {
        // The catalogue crosses into the worker and binds there, as importModuleWorkbook's own does (module-importer.test.js).
        const catalogue = { blueprints: [ { key: "headerObject", types: [ "headerObject" ] } ], published: { P001: { header: "headerObject" } } };
        const module = await readUpload( await workbookBytes( moduleSheets() ), { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx", catalogue: catalogue } );
        assert.deepEqual( [ module.version.kind, module.version.spec, module.version.messages.length, module.anomalies, module.readBlocking ],
            [ "module", "e-prescription", 3, [], false ] );
        assert.deepEqual( module.version.blueprintBindings.filter( ( binding ) => binding.message === "P001" ),
            [ { message: "P001", element: "header", blueprint: "headerObject", by: "type" } ] );
        const rules = await readUpload( await workbookBytes( rulesSheets( [ "RL001", "RL002" ] ) ), { spec: "rules", kind: "rules", fileName: "rules.xlsx" } );
        assert.deepEqual( [ rules.version.kind, rules.version.rules.map( ( rule ) => [ rule.id, rule.lifecycle ] ), rules.readBlocking ],
            [ "rules", [ [ "RL001", "active" ], [ "RL002", "active" ] ], false ] );
        const list = await readUpload( await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] ), { spec: "CL001", kind: "code-list", fileName: "CL001.XLSX" } );
        assert.deepEqual( [ list.version.kind, list.version.spec, list.version.version, list.anomalies, list.readBlocking ], [ "code-list", "CL001", null, [], false ] );
        assert.deepEqual( list.version.list.entries.map( ( entry ) => [ entry.key, entry.description.bg, entry.values, entry.since ] ),
            [ [ "1", "Мъж", [ "M" ], "1.5.0" ], [ "2", "Жена", [ "F" ], "1.5.0" ] ] );
    } );

    it( "gives a code list only what its file carries, and leaves out what it does not", async () => {
        const sheetRead = await readUpload( await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] ), { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } );
        assert.deepEqual( Object.keys( sheetRead.version.list ).sort(), [ "columns", "entries", "id", "keyType", "name", "notes", "source" ] );
        assert.deepEqual( [ sheetRead.version.list.name, sheetRead.version.list.notes, sheetRead.version.list.keyType ], [ { bg: "Пол" }, [ "Източник: тест" ], "integer" ] );
        // Without a title row the sheet names no list, so no name is carried, rather than a null one that would clear it.
        const untitled = await readUpload( await workbookBytes( [ listSheet( "CL001", ENTRIES, { title: null } ) ] ), { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } );
        assert.equal( "name" in untitled.version.list, false );
        const csvRead = await readUpload( Buffer.from( `${ CSV_HEADER }1,Мъж,Male,,,M,1.5.0,\r\n` ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } );
        assert.deepEqual( Object.keys( csvRead.version.list ).sort(), [ "columns", "entries", "id", "keyType", "source" ] );
    } );

    it( "refuses a file over the size limit before reading it", async () => {
        // Not a workbook at all: a read would refuse it as "format", so "size" shows nothing was read.
        await assert.rejects( readUpload( Buffer.from( "this is not a workbook" ), { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx", limits: { maxBytes: 8 } } ),
            refusedFor( REFUSAL.SIZE ) );
    } );

    it( "refuses an archive that inflates past the limit while its declared sizes are small", async () => {
        const bytes = await withLyingSize( "docProps/app.xml", { content: `<a>${ " ".repeat( 4 * 1048576 ) }</a>`, declared: 64 } );
        const limit = 1048576;
        const declared = [ ...declaredSizes( bytes ).values() ].reduce( ( sum, size ) => sum + size, 0 );
        assert.ok( declared < limit / 10, `declared ${ declared }` );
        await assert.rejects( readUpload( bytes, { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx", limits: { maxInflatedBytes: limit } } ),
            refusedFor( REFUSAL.INFLATED ) );
    } );

    it( "refuses a broken archive", async () => {
        // A size that overstates its part by a byte: jszip refuses the part once it has inflated it, and its sentence comes
        // along as the cause, for a log to say what was wrong.
        await assert.rejects( readUpload( await withLyingSize( "docProps/app.xml" ), { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" } ),
            ( error ) => refusedFor( REFUSAL.FORMAT )( error ) && /size mismatch/.test( error.cause.message ) );
    } );

    it( "refuses a read that runs past the time limit", async () => {
        // The worker alone takes longer than a millisecond to start, so the read is still running when the limit passes.
        await assert.rejects( readUpload( await workbookBytes( moduleSheets() ), { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx",
            limits: { timeoutMs: 1 } } ), refusedFor( REFUSAL.TIME ) );
    } );

    it( "refuses a read whose heap passes the memory limit", async () => {
        await assert.rejects( readUpload( await workbookBytes( moduleSheets() ), { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx",
            limits: { maxMemoryMb: 4 } } ), refusedFor( REFUSAL.MEMORY ) );
    } );

    it( "refuses a CSV in Windows-1251", async () => {
        // Windows-1251 puts А…я at 0xC0…0xFF, and no UTF-8 sequence starts with a run of those.
        const cp1251 = ( text ) => Buffer.from( Array.from( text, ( letter ) => {
            const code = letter.codePointAt( 0 );
            return code >= 0x410 && code <= 0x44F ? code - 0x350 : code;
        } ) );
        await assert.rejects( readUpload( cp1251( `${ CSV_HEADER }1,Мъж,Male,Мъж,Male,M,1.5.0,\r\n` ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } ),
            refusedFor( REFUSAL.ENCODING ) );
    } );

    it( "refuses a CSV renamed to .xlsx, and a workbook renamed to .csv", async () => {
        const csv = Buffer.from( `${ CSV_HEADER }1,Мъж,Male,Мъж,Male,M,1.5.0,\r\n` );
        const workbook = await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] );
        await assert.rejects( readUpload( csv, { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } ), refusedFor( REFUSAL.FORMAT ) );
        await assert.rejects( readUpload( workbook, { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } ), refusedFor( REFUSAL.FORMAT ) );
        // Nor anything else: an old binary workbook, or an archive that holds no workbook.
        await assert.rejects( readUpload( workbook, { spec: "CL001", kind: "code-list", fileName: "CL001.xls" } ), refusedFor( REFUSAL.FORMAT ) );
        const zip = new JSZip();
        zip.file( "readme.txt", "not a workbook" );
        await assert.rejects( readUpload( await zip.generateAsync( { type: "nodebuffer" } ), { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } ),
            refusedFor( REFUSAL.FORMAT ) );
    } );

    it( "refuses a one-sheet workbook whose sheet is another list, and one with two sheets", async () => {
        await assert.rejects( readUpload( await workbookBytes( [ listSheet( "CL002", ENTRIES ) ] ), { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } ),
            refusedFor( REFUSAL.SPEC ) );
        await assert.rejects( readUpload( await workbookBytes( [ listSheet( "CL001", ENTRIES ), sheet( "Change Notes", [ row( 1, [ "Версия 1.5.33" ] ) ] ) ] ),
            { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } ), refusedFor( REFUSAL.SHEETS ) );
        // The whole nomenclatures workbook is a migration input only (staff-area design §6.3).
        await assert.rejects( readUpload( await workbookBytes( nomenclatureSheets( [ "CL001" ] ) ), { spec: "CL001", kind: "code-list", fileName: "nomenclatures.xlsx" } ),
            refusedFor( REFUSAL.SHEETS ) );
    } );

    it( "refuses a code list's file for a module or the rules, and a workbook of another kind", async () => {
        const module = { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" };
        await assert.rejects( readUpload( Buffer.from( `${ CSV_HEADER }1,Мъж,,,,,,\r\n` ), { ...module, fileName: "CL001.csv" } ), refusedFor( REFUSAL.SPEC ) );
        await assert.rejects( readUpload( await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] ), module ), refusedFor( REFUSAL.SPEC ) );
        await assert.rejects( readUpload( await workbookBytes( rulesSheets() ), module ), refusedFor( REFUSAL.SPEC ) );
        await assert.rejects( readUpload( await workbookBytes( nomenclatureSheets( [ "CL001" ] ) ), module ), refusedFor( REFUSAL.SPEC ) );
        await assert.rejects( readUpload( await workbookBytes( moduleSheets() ), { spec: "rules", kind: "rules", fileName: "rules.xlsx" } ), refusedFor( REFUSAL.SPEC ) );
    } );

    it( "a list's CSV from the public download reads back to the same entries", async () => {
        const entries = [
            { key: "1", description: { bg: "Мъж, възрастен", en: "Male" }, display: { bg: "Ред\nвтори ред", en: null }, values: [ "M" ], since: "1.5.0", validUntil: null },
            { key: "2", description: { bg: "Жена \"в кавички\"", en: "-female" }, display: { bg: null, en: null }, values: [ null ], since: null, validUntil: "1.5.33" }
        ];
        // Column 9 in the list's sheet; the download writes it sixth all the same, so the read gives its title and no place.
        const columns = [ { title: "NHIF Code", column: 9 } ];
        const csv = codeListCsv( { list: { id: "CL001", columns: columns, entries: entries } } );
        const read = await readUpload( Buffer.from( csv, "utf8" ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } );
        assert.deepEqual( read.version.list.entries.map( ( entry ) => ( { ...entry, source: undefined } ) ), entries.map( ( entry ) => ( { ...entry, source: undefined } ) ) );
        assert.deepEqual( [ read.version.list.columns.map( ( column ) => column.title ), read.anomalies, read.readBlocking ], [ [ "NHIF Code" ], [], false ] );
    } );

    it( "a missing sheet or header is a reading blocker", async () => {
        const noConditions = await readUpload( await workbookBytes( moduleSheets().filter( ( one ) => one.name !== "Conditions" ) ),
            { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" } );
        assert.deepEqual( [ noConditions.anomalies.filter( ( anomaly ) => anomaly.type === "missing-sheet" ).map( ( anomaly ) => anomaly.details.sheet ), noConditions.readBlocking ],
            [ [ "Conditions" ], true ] );
        const headless = await readUpload( await workbookBytes( [ listSheet( "CL001", ENTRIES, { header: [ "Код", ...LIST_HEADER.slice( 1 ) ] } ) ] ),
            { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } );
        assert.deepEqual( [ types( headless.anomalies ), headless.version.list.entries, headless.readBlocking ], [ [ "missing-header-row" ], [], true ] );
        const headlessCsv = await readUpload( Buffer.from( "1,Мъж,Male,,,M,1.5.0,\r\n" ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } );
        assert.deepEqual( [ types( headlessCsv.anomalies ), headlessCsv.readBlocking ], [ [ "missing-header-row" ], true ] );
    } );

    it( "a repeated key is a reading blocker, and its row is not silently dropped", async () => {
        const repeated = [ ...ENTRIES, [ "1", "Отново", "Again", "", "", "X", "v1.5.0" ] ];
        const fromSheet = await readUpload( await workbookBytes( [ listSheet( "CL001", repeated ) ] ), { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } );
        const fromCsv = await readUpload( Buffer.from( `${ CSV_HEADER }1,Мъж,,,,M,,\r\n2,Жена,,,,F,,\r\n1,Отново,,,,X,,\r\n` ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } );
        for ( const [ read, rows ] of [ [ fromSheet, { firstRow: 5, row: 7 } ], [ fromCsv, { firstRow: 2, row: 4 } ] ] ) {
            assert.equal( read.readBlocking, true );
            assert.deepEqual( read.anomalies.map( ( anomaly ) => [ anomaly.type, anomaly.level, anomaly.row, anomaly.details ] ),
                [ [ "duplicate-key", "blocking", rows.row, { key: "1", ...rows } ] ] );
        }
    } );

    // PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021), so a load of a file that carried one was a 500 there after a check that passed
    // (plan 9b's final review, I3). The decoder takes byte 0x00 as text, and exceljs decodes a workbook's `_x0000_` into it.
    it( "refuses U+0000 anywhere in a CSV's text, as format, before it is read", async () => {
        const csvs = [
            [ "a key", `${ CSV_HEADER }1,Мъж,Male,,,M,1.5.0,\r\nA\u0000B,Жена,Female,,,F,1.5.0,\r\n` ],
            [ "a column's title", "key,description_bg,description_en,display_bg,display_en,NHIF\u0000Code,since,valid_until\r\n1,Мъж,Male,,,M,1.5.0,\r\n" ],
            [ "a cell", `${ CSV_HEADER }1,М\u0000ъж,Male,,,M,1.5.0,\r\n` ],
            [ "a field no title names", `${ CSV_HEADER }1,Мъж,Male,,,M,1.5.0,,\u0000\r\n` ]
        ];
        for ( const [ where, text ] of csvs ) {
            await assert.rejects( readUpload( Buffer.from( text ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } ),
                ( error ) => refusedFor( REFUSAL.FORMAT )( error ) && /U\+0000/.test( error.cause.message ), where );
        }
    } );

    it( "refuses U+0000 that a workbook's _x0000_ decodes to, as format", async () => {
        const zip = await JSZip.loadAsync( await workbookBytes( moduleSheets() ) );
        const strings = await zip.file( "xl/sharedStrings.xml" ).async( "string" );
        const escaped = strings.replace( /<t>([^<]*)Header([^<]*)<\/t>/, "<t>$1Hea_x0000_der$2</t>" );
        assert.notEqual( escaped, strings, "the escape is in the file" );
        zip.file( "xl/sharedStrings.xml", escaped );
        await assert.rejects( readUpload( await zip.generateAsync( { type: "nodebuffer", compression: "DEFLATE" } ), { spec: "e-prescription", kind: "module",
            fileName: "e-prescription.xlsx" } ), ( error ) => refusedFor( REFUSAL.FORMAT )( error ) && /U\+0000/.test( error.cause.message ) );
    } );

    // PostgreSQL refuses an index row over 2,704 bytes (SQLSTATE 54000), and an item's key is in two indexes: an incompressible key of
    // 2,639 bytes failed the load there (measured through loadUpload, plan 9b's final review, I3). So a key over MAX_KEY_BYTES is refused.
    it( "refuses an item's key or a column's title longer than the bound, as format, and takes one at the bound", async () => {
        const of = ( bytes ) => "K".repeat( bytes );
        await readUpload( Buffer.from( `${ CSV_HEADER }1,Мъж,Male,,,M,1.5.0,\r\n${ of( MAX_KEY_BYTES - "entry:#1".length ) },Жена,Female,,,F,1.5.0,\r\n` ),
            { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } );
        const longKey = `${ CSV_HEADER }1,Мъж,Male,,,M,1.5.0,\r\n${ of( MAX_KEY_BYTES ) },Жена,Female,,,F,1.5.0,\r\n`;
        // Two bytes a letter: the bound is on the bytes PostgreSQL stores, not on the letters.
        const longCyrillic = `${ CSV_HEADER }1,Мъж,Male,,,M,1.5.0,\r\n${ "Ж".repeat( MAX_KEY_BYTES / 2 ) },Жена,Female,,,F,1.5.0,\r\n`;
        const longTitle = `key,description_bg,description_en,display_bg,display_en,${ of( MAX_KEY_BYTES ) },since,valid_until\r\n1,Мъж,Male,,,M,1.5.0,\r\n`;
        for ( const [ what, text ] of [ [ "a key", longKey ], [ "a key in Cyrillic", longCyrillic ], [ "a column's title", longTitle ] ] ) {
            await assert.rejects( readUpload( Buffer.from( text ), { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } ),
                ( error ) => refusedFor( REFUSAL.FORMAT )( error ) && /longer than/.test( error.cause.message ), what );
        }
    } );

    it( "a blocking anomaly the content check finds again does not block the read, and one it cannot find does", async () => {
        const withSender = ( values ) => moduleSheets().map( ( one ) => ( one.name === "P001"
            ? messageSheet( "P001", [ ...prescriptionRows().filter( ( kept ) => kept.number !== 4 ), element( 4, 1, "field", { name: "Type of sender", req: "R",
                card: "1..1", type: "Codeable Concept", codeList: "CL018", tag: "sender", attribute: "value", ...values } ) ] )
            : one ) );
        const read = async ( values ) => readUpload( await workbookBytes( withSender( values ) ), { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" } );
        // A field without a tag is kept as it is, so the check finds it in the stored version: saved, and it stops submission.
        const untagged = await read( { tag: "---" } );
        assert.deepEqual( [ types( untagged.anomalies ), untagged.anomalies[ 0 ].level, untagged.readBlocking ], [ [ "missing-tag" ], "blocking", false ] );
        // "*..*" (twice in e-Hospitalization 1.1.1) is stored as no cardinality at all, so the check could never find it again.
        const unreadable = await read( { card: "*..*" } );
        assert.deepEqual( [ types( unreadable.anomalies ), unreadable.readBlocking ], [ [ "invalid-cardinality" ], true ] );
    } );

    it( "does not read the change notes, which an upload leaves to the portal", async () => {
        const without = await readUpload( await workbookBytes( moduleSheets().filter( ( one ) => one.name !== "Change Notes" ) ),
            { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" } );
        assert.deepEqual( [ without.anomalies, without.readBlocking ], [ [], false ] );
        const misnamed = await readUpload( await workbookBytes( moduleSheets() ), { spec: "e-prescription", kind: "module", fileName: "e-prescription v9.9.9.xlsx" } );
        assert.deepEqual( misnamed.anomalies, [] );
    } );

    describe( "what a file cannot make the reader do", () => {
        let server;
        let address;

        before( async () => {
            server = listener();
            await new Promise( ( resolve ) => server.listen( 0, "127.0.0.1", resolve ) );
            address = `http://127.0.0.1:${ server.address().port }/`;
        } );

        after( () => server.close() );

        it( "an external entity in a workbook's XML is never resolved", async () => {
            const secret = path.join( fs.mkdtempSync( path.join( os.tmpdir(), "hdp-xxe-" ) ), "secret.txt" );
            fs.writeFileSync( secret, "SECRET" );
            const doctype = ( root ) => `<!DOCTYPE ${ root } [<!ENTITY file SYSTEM "file:///${ secret.replace( /\\/g, "/" ) }"><!ENTITY net SYSTEM "${ address }">]>`;
            const withEntity = async ( bytes, part, root, edit ) => {
                const zip = await JSZip.loadAsync( bytes );
                const xml = await zip.file( part ).async( "string" );
                zip.file( part, edit( xml.replace( /^(<\?xml[^>]*\?>)/, `$1${ doctype( root ) }` ) ) );
                return zip.generateAsync( { type: "nodebuffer", compression: "DEFLATE" } );
            };
            // In a code list's sheet, read by the streaming reader, as an inline string…
            const list = await withEntity( await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] ), "xl/worksheets/sheet1.xml", "worksheet",
                ( xml ) => xml.replace( /<c r="B5"([^>]*?) t="s"([^>]*)><v>\d+<\/v><\/c>/, "<c r=\"B5\"$1 t=\"inlineStr\"$2><is><t>&file;&net;</t></is></c>" ) );
            assert.match( await ( await JSZip.loadAsync( list ) ).file( "xl/worksheets/sheet1.xml" ).async( "string" ), /<t>&file;&net;<\/t>/ );
            // Refused by the scan, which names the part, and not left to the parser, whose refusal would say something else.
            await assert.rejects( readUpload( list, { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } ), declaresDoctype( "xl/worksheets/sheet1.xml" ) );
            // …and in a module's shared strings, read by the full reader.
            const module = await withEntity( await workbookBytes( moduleSheets() ), "xl/sharedStrings.xml", "sst", ( xml ) => xml.replace( ">Header<", ">&file;&net;<" ) );
            assert.match( await ( await JSZip.loadAsync( module ) ).file( "xl/sharedStrings.xml" ).async( "string" ), />&file;&net;</ );
            await assert.rejects( readUpload( module, { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" } ), declaresDoctype( "xl/sharedStrings.xml" ) );
            assert.equal( server.hits, 0 );
        } );

        // exceljs routes a part by a pattern it matches anywhere in the name (`xl/worksheets/sheet(\d+)[.]xml`), so a part named
        // `sheet9.xml.x` is parsed as a worksheet. The scan, anchored at the name's end, passed it by (plan 9b's final review).
        it( "scans every part exceljs would parse, whatever follows its .xml", async () => {
            const zip = await JSZip.loadAsync( await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] ) );
            const xml = await zip.file( "xl/worksheets/sheet1.xml" ).async( "string" );
            zip.file( "xl/worksheets/sheet9.xml.x", xml.replace( /^(<\?xml[^>]*\?>)/, `$1<!DOCTYPE worksheet [<!ENTITY net SYSTEM "${ address }">]>` ) );
            const bytes = await zip.generateAsync( { type: "nodebuffer", compression: "DEFLATE" } );
            for ( const [ kind, spec, fileName ] of [ [ "code-list", "CL001", "CL001.xlsx" ], [ "module", "e-prescription", "e-prescription.xlsx" ] ] ) {
                await assert.rejects( readUpload( bytes, { spec: spec, kind: kind, fileName: fileName } ), declaresDoctype( "xl/worksheets/sheet9.xml.x" ), kind );
            }
            assert.equal( server.hits, 0 );
        } );

        it( "refuses a DOCTYPE in any XML part, used or not, wherever the inflated stream splits it", async () => {
            // exceljs' parser would read past a DTD whose entities nothing uses; the refusal does not depend on it. A comment
            // may stand before a DOCTYPE, so one can sit anywhere in a part: stored uncompressed, the part reaches the
            // reader in 16 KiB chunks (jszip's DataWorker), and here "<!DOCTYPE" straddles the first two.
            const bytes = await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] );
            const zip = await JSZip.loadAsync( bytes );
            const xml = await zip.file( "xl/styles.xml" ).async( "string" );
            const declaration = /^<\?xml[^>]*\?>/.exec( xml )[ 0 ];
            const padding = 16 * 1024 - 4 - Buffer.byteLength( declaration ) - "<!---->".length;
            const padded = `${ declaration }<!--${ "x".repeat( padding ) }--><!DOCTYPE styleSheet [<!ENTITY net SYSTEM "${ address }">]>${ xml.slice( declaration.length ) }`;
            assert.equal( Buffer.from( padded ).indexOf( "<!DOCTYPE" ), 16 * 1024 - 4 );
            zip.file( "xl/styles.xml", padded, { compression: "STORE" } );
            await assert.rejects( readUpload( await zip.generateAsync( { type: "nodebuffer", compression: "DEFLATE" } ), { spec: "CL001", kind: "code-list",
                fileName: "CL001.xlsx" } ), declaresDoctype( "xl/styles.xml" ) );
            assert.equal( server.hits, 0 );
        } );

        it( "a formula's cached value is read and the formula is never run", async () => {
            const formulas = ( cell ) => ( worksheet ) => {
                // Run, 1+1 would be 2 and the web service would be called; read, each is the value the file cached.
                worksheet.getCell( cell[ 0 ] ).value = { formula: "1+1", result: 7 };
                worksheet.getCell( cell[ 1 ] ).value = { formula: `WEBSERVICE("${ address }")`, result: "кеширано" };
            };
            const list = await decorated( [ listSheet( "CL001", ENTRIES ) ], ( workbook ) => formulas( [ "B5", "C5" ] )( workbook.getWorksheet( "CL001" ) ) );
            const listRead = await readUpload( list, { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } );
            assert.deepEqual( listRead.version.list.entries[ 0 ].description, { bg: "7", en: "кеширано" } );
            // The header row of P001 is row 3; its description is column M.
            const module = await decorated( moduleSheets(), ( workbook ) => formulas( [ "M3", "M4" ] )( workbook.getWorksheet( "P001" ) ) );
            const moduleRead = await readUpload( module, { spec: "e-prescription", kind: "module", fileName: "e-prescription.xlsx" } );
            const header = moduleRead.version.messages[ 0 ].elements[ 0 ];
            assert.deepEqual( [ header.description.bg, header.children[ 0 ].description.bg ], [ "7", "кеширано" ] );
            assert.equal( server.hits, 0 );
        } );
    } );

    it( "leaves the caller's bytes as they were", async () => {
        const bytes = await workbookBytes( [ listSheet( "CL001", ENTRIES ) ] );
        const copy = Buffer.from( bytes );
        await readUpload( bytes, { spec: "CL001", kind: "code-list", fileName: "CL001.xlsx" } );
        assert.ok( bytes.equals( copy ) );
    } );

    it( "takes no nomenclatures workbook, and no limit that is not a positive number", async () => {
        const bytes = Buffer.from( CSV_HEADER );
        await assert.rejects( readUpload( bytes, { spec: "nomenclatures", kind: "nomenclatures", fileName: "n.xlsx" } ), TypeError );
        await assert.rejects( readUpload( bytes, { spec: "CL001", kind: "code-list", fileName: "CL001.csv", limits: { timeoutMs: 0 } } ), TypeError );
        // Past the longest delay setTimeout keeps, Node fires at once, and every read would be refused for its time.
        await assert.rejects( readUpload( bytes, { spec: "CL001", kind: "code-list", fileName: "CL001.csv", limits: { timeoutMs: 2 ** 31 } } ), TypeError );
        await assert.rejects( readUpload( "text", { spec: "CL001", kind: "code-list", fileName: "CL001.csv" } ), TypeError );
    } );

    it( "declares its default limits, frozen", () => {
        assert.ok( Object.isFrozen( DEFAULT_LIMITS ) );
        assert.deepEqual( Object.keys( DEFAULT_LIMITS ).sort(), [ "maxBytes", "maxInflatedBytes", "maxMemoryMb", "timeoutMs" ] );
    } );
} );

// The largest real files, read under the default limits: the measurement they were set from (limits.js), kept true.
const PUBLIC = path.resolve( __dirname, "../../../.fixtures/public" );
const fixture = ( name ) => path.join( PUBLIC, name );
const PRESENT = [ "ehospitalization-1.1.1.xlsx", "rules-1.1.1.xlsx", "nomenclatures-1.5.33.xlsx" ].every( ( name ) => fs.existsSync( fixture( name ) ) );

// In CI a missing fixture is a failure, never a skip: a skipped regression test looks exactly like a passing one.
if ( !PRESENT && process.env.CI ) {
    throw new Error( "The public fixtures are missing: CI must run `npm run fixtures:fetch` before the tests." );
}

describe( "readUpload, the largest real files under the default limits", { skip: PRESENT ? false : "run `npm run fixtures:fetch` first" }, () => {

    it( "reads e-Hospitalization 1.1.1, the largest module, whose H019 and H020 have no header and block it", async () => {
        const read = await readUpload( fs.readFileSync( fixture( "ehospitalization-1.1.1.xlsx" ) ), { spec: "e-hospitalization", kind: "module",
            fileName: "ehospitalization-1.1.1.xlsx" } );
        assert.equal( read.version.messages.length, 21 );
        assert.deepEqual( read.anomalies.filter( ( anomaly ) => anomaly.type === "missing-header-row" ).map( ( anomaly ) => anomaly.sheet ), [ "H019", "H020" ] );
        assert.equal( read.readBlocking, true );
    } );

    it( "reads the rules 1.1.1", async () => {
        const read = await readUpload( fs.readFileSync( fixture( "rules-1.1.1.xlsx" ) ), { spec: "rules", kind: "rules", fileName: "rules-1.1.1.xlsx" } );
        assert.deepEqual( [ read.version.rules.length, read.readBlocking ], [ 97, false ] );
    } );

    it( "reads CL011, the largest list, from its CSV download", async () => {
        let list = null;
        for await ( const raw of streamSheets( fixture( "nomenclatures-1.5.33.xlsx" ) ) ) {
            if ( raw.name.trim() === "CL011" ) {
                list = readCodeListSheet( raw ).codeList;
                break;
            }
        }
        const bytes = Buffer.from( codeListCsv( { list: list } ), "utf8" );
        assert.ok( bytes.length > 24e6 && bytes.length < DEFAULT_LIMITS.maxBytes, `${ bytes.length } B` );
        const read = await readUpload( bytes, { spec: "CL011", kind: "code-list", fileName: "CL011.csv" } );
        assert.equal( read.version.list.entries.length, list.entries.length );
        assert.equal( read.readBlocking, false );
    } );
} );
