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
 * A code list read back from its CSV download (plan 9b, Task 3; Boris, 2026-11-20): the inverse of `codeListCsv` for
 * every field the layout carries, and checked as the sheet reader checks a row.
 */

const { describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const { readCodeListCsv } = require( "#code-list-csv" );
const { UploadRefusedError } = require( "#upload-limits" );

const SOURCE = { sheet: "CL009", row: 5 };
const entry = ( key, overrides = {} ) => ( { key: key, description: { bg: `Запис ${ key }`, en: `Entry ${ key }` }, display: { bg: null, en: null },
    values: [ `N${ key }`, null ], since: "1.5.0", validUntil: null, source: SOURCE, ...overrides } );

// A list shaped as the importer stores one, with the texts a register update carries: commas, quotes and line breaks in
// Bulgarian descriptions, empty fields, and values a spreadsheet would run as formulas.
const LIST = Object.freeze( {
    id: "CL009", name: { bg: "Лекарствени продукти", en: null }, status: "in-use", dynamic: true, visibility: null, remark: null, notes: [ "Източник: ИАЛ" ],
    keyType: "string", columns: [ { title: "NHIF Code", column: 6 }, { title: "ATC Code", column: 7 } ],
    entries: [
        entry( "0001", { description: { bg: "Парацетамол, таблетки 500 mg", en: "Paracetamol, tablets" } } ),
        entry( "0002", { description: { bg: "Първи ред\nвтори ред, със запетая", en: null }, display: { bg: "Кавички \"в текста\"", en: "-1 dose" },
            values: [ "+359", "N02BE01" ], since: "1.5.28", validUntil: "1.5.33" } ),
        entry( "0003", { description: { bg: "=СУМА(А1)", en: "@home" }, values: [ null, null ], since: null } ),
        entry( "1004", { description: { bg: "", en: null } } )
    ],
    source: { sheet: "CL009", row: 4 }
} );
// A model never holds an empty text: the sheet reader reads one as null.
const STORED = LIST.entries.map( ( one ) => ( one.description.bg === "" ? { ...one, description: { ...one.description, bg: null } } : one ) );
// Where an entry was read from is no part of the list: a sheet's row and a CSV's record differ.
const withoutSource = ( entries ) => entries.map( ( one ) => Object.fromEntries( Object.entries( one ).filter( ( [ field ] ) => field !== "source" ) ) );
const download = () => codeListCsv( { list: { ...LIST, entries: STORED } } );
const read = ( text ) => readCodeListCsv( text, { spec: "CL009" } );
const types = ( anomalies ) => anomalies.map( ( anomaly ) => anomaly.type );
const titles = ( columns ) => columns.map( ( column ) => column.title );
const csv = ( lines ) => lines.map( ( fields ) => fields.map( ( field ) => `"${ field.replaceAll( "\"", "\"\"" ) }"` ).join( "," ) ).join( "\r\n" ) + "\r\n";
const HEADER = [ "key", "description_bg", "description_en", "display_bg", "display_en", "NHIF Code", "since", "valid_until" ];

describe( "readCodeListCsv", () => {

    it( "a list's CSV from the public download reads back to the same entries", () => {
        const text = download();
        for ( const [ variant, input ] of [ [ "as downloaded, with a BOM and CRLF", text ], [ "without the BOM", text.slice( 1 ) ],
            [ "with LF line ends", text.replace( /\r\n/g, "\n" ) ] ] ) {
            const { codeList, anomalies } = read( input );
            assert.deepEqual( withoutSource( codeList.entries ), withoutSource( STORED ), variant );
            assert.deepEqual( titles( codeList.columns ), titles( LIST.columns ), variant );
            assert.deepEqual( anomalies, [], variant );
        }
    } );

    it( "reads back a list whose own columns stand elsewhere in its sheet, with the same entries and titles", () => {
        // 43 of 1.5.33's 183 lists place their own columns away from 6, 7, …; the download writes them after display_en
        // all the same, so where the CSV holds a column says nothing of where the list keeps it (task 3 review).
        const list = { ...LIST, columns: [ { title: "NHIF Code", column: 8 }, { title: "Група", column: 11 } ],
            entries: STORED.map( ( one, index ) => ( { ...one, values: [ one.values[ 0 ], index % 2 ? "Първа група" : null ] } ) ) };
        const { codeList, anomalies } = read( codeListCsv( { list: list } ) );
        assert.deepEqual( withoutSource( codeList.entries ), withoutSource( list.entries ) );
        assert.deepEqual( titles( codeList.columns ), [ "NHIF Code", "Група" ] );
        assert.deepEqual( anomalies, [] );
    } );

    // The download writes a list's own columns before `since` and `valid_until`. A column of the list titled as one of those came first, and
    // taken for it, the entry's version read as the column's value and the value as the version, with no anomaly (CodeRabbit on PR 11).
    it( "reads back a list whose own column is titled as a field the layout writes after it", () => {
        const list = { ...LIST, columns: [ { title: "since", column: 6 }, { title: "valid_until", column: 7 } ],
            entries: STORED.map( ( one, index ) => ( { ...one, values: [ `${ index }.0.0`, index % 2 ? "колона" : null ] } ) ) };
        const { codeList, anomalies } = read( codeListCsv( { list: list } ) );
        assert.deepEqual( withoutSource( codeList.entries ), withoutSource( list.entries ) );
        assert.deepEqual( titles( codeList.columns ), [ "since", "valid_until" ] );
        assert.deepEqual( anomalies, [] );
    } );

    it( "carries only what the layout carries: the list's ID is the spec's, and its name, notes, flags and column positions are not set", () => {
        const { codeList } = read( download() );
        assert.deepEqual( Object.keys( codeList ).sort(), [ "columns", "entries", "id", "source" ] );
        // A column's place is the list's, and the loader takes it from the development version by title.
        assert.deepEqual( codeList.columns, [ { title: "NHIF Code" }, { title: "ATC Code" } ] );
        assert.equal( codeList.id, "CL009" );
        assert.deepEqual( codeList.entries.map( ( one ) => one.source ), [ 2, 3, 4, 5 ].map( ( row ) => ( { sheet: "CL009", row: row } ) ) );
    } );

    it( "reads RFC 4180: doubled quotes, a line break inside quotes, unquoted fields and a trailing empty field", () => {
        const text = "key,description_bg,description_en,display_bg,display_en,since,valid_until\r\n"
            + "1,\"Ред\r\nдруг ред\",plain,\"он каза \"\"да\"\"\",,1.5.0,\n"
            + "2,без кавички,,,,,\r";
        const { codeList, anomalies } = read( text );
        assert.deepEqual( anomalies, [] );
        assert.deepEqual( codeList.entries.map( ( one ) => [ one.key, one.description.bg, one.description.en, one.display.bg, one.since, one.validUntil ] ),
            [ [ "1", "Ред\nдруг ред", "plain", "он каза \"да\"", "1.5.0", null ], [ "2", "без кавички", null, null, null, null ] ] );
    } );

    it( "takes the download's apostrophe off a formula only, and keeps one that is the value's own", () => {
        const { codeList } = read( csv( [ HEADER, [ "1", "'-тест", "'=x", "'a", "a'", "'@", "", "" ] ] ) );
        assert.deepEqual( [ codeList.entries[ 0 ].description, codeList.entries[ 0 ].display, codeList.entries[ 0 ].values ],
            [ { bg: "-тест", en: "=x" }, { bg: "'a", en: "a'" }, [ "@" ] ] );
    } );

    // A value of the list's own that starts with an apostrophe before a formula character was written as it was, and read back without its
    // apostrophe, as if the download had escaped it: `'=x` came back `=x` (CodeRabbit on PR 11). Escaped as a formula is, it reads back
    // whole. No text of the 59,356 entries in the public lists starts with an apostrophe at all (cr11-apostrophe-scan.txt), so no file
    // downloaded before reads otherwise.
    it( "reads back a value that starts with apostrophes before a formula character, as the download wrote it", () => {
        const own = [ "'=x", "''-1", "'a", "=x", "'", "'''@home" ];
        const list = { ...LIST, columns: [ { title: "NHIF Code", column: 6 } ],
            entries: own.map( ( text, index ) => entry( `${ 2001 + index }`, { description: { bg: text, en: null }, display: { bg: null, en: text }, values: [ text ] } ) ) };
        const { codeList, anomalies } = read( codeListCsv( { list: list } ) );
        assert.deepEqual( anomalies, [] );
        assert.deepEqual( codeList.entries.map( ( one ) => [ one.description.bg, one.display.en, one.values[ 0 ] ] ), own.map( ( text ) => [ text, text, text ] ) );
    } );

    it( "refuses text that is not CSV: a quote that never closes, or text after one", () => {
        const refused = ( error ) => error instanceof UploadRefusedError && error.reason === "format";
        assert.throws( () => read( "key,description_bg\r\n1,\"не се затваря\r\n2,x\r\n" ), refused );
        assert.throws( () => read( "key,description_bg\r\n1,\"затворена\"и още\r\n" ), refused );
    } );

    it( "reports a missing header, and a header without the layout's titles, and reads no entry", () => {
        const headless = read( csv( [ [ "1", "Първи" ] ] ) );
        assert.deepEqual( [ types( headless.anomalies ), headless.codeList.entries ], [ [ "missing-header-row" ], [] ] );
        const template = read( csv( [ [ "Key", "Description BG" ], [ "1", "Първи" ] ] ) );
        assert.deepEqual( types( template.anomalies ), [ "missing-header-row" ] );
        const short = read( csv( [ [ "key", "description_bg", "description_en", "display_bg", "since", "valid_until" ], [ "1", "a", "b", "c", "", "" ] ] ) );
        assert.deepEqual( short.anomalies.map( ( anomaly ) => [ anomaly.type, anomaly.level, anomaly.details.column ] ), [ [ "missing-column", "blocking", "display_en" ] ] );
        assert.deepEqual( short.codeList.entries, [] );
        const noVersions = read( csv( [ HEADER.slice( 0, 6 ), [ "1", "a", "b", "c", "d", "e" ] ] ) );
        assert.deepEqual( noVersions.anomalies.map( ( anomaly ) => anomaly.details.column ), [ "since", "valid_until" ] );
    } );

    it( "reports a value in a column with no title, which would otherwise be dropped, and ignores a spreadsheet's empty padding", () => {
        const padded = read( csv( [ [ ...HEADER, "", "" ], [ "1", "a", "", "", "", "N1", "", "", "", "" ], [ "2", "b", "", "", "", "N2", "", "", "", "" ] ] ) );
        assert.deepEqual( [ padded.anomalies, padded.codeList.entries.length ], [ [], 2 ] );
        const stray = read( csv( [ [ ...HEADER, "" ], [ "1", "a", "", "", "", "N1", "", "", "" ], [ "2", "b", "", "", "", "N2", "", "", "бележка" ] ] ) );
        assert.deepEqual( stray.anomalies.map( ( anomaly ) => [ anomaly.type, anomaly.level, anomaly.row, anomaly.column ] ), [ [ "untitled-column", "blocking", 3, 9 ] ] );
        const beyond = read( csv( [ HEADER, [ "1", "a", "", "", "", "N1", "", "", "извън" ] ] ) );
        assert.deepEqual( types( beyond.anomalies ), [ "untitled-column" ] );
        const untitled = read( csv( [ [ "key", "description_bg", "description_en", "display_bg", "display_en", "", "since", "valid_until" ], [ "1", "a", "", "", "", "N1", "", "" ] ] ) );
        assert.deepEqual( [ types( untitled.anomalies ), untitled.codeList.columns ], [ [ "untitled-column" ], [] ] );
    } );

    it( "reads a record shorter than the header with its last fields empty, and skips a blank one", () => {
        const { codeList, anomalies } = read( "key,description_bg,description_en,display_bg,display_en,NHIF Code,since,valid_until\r\n1,Първи\r\n\r\n2,Втори,Second\r\n" );
        assert.deepEqual( anomalies, [] );
        assert.deepEqual( codeList.entries.map( ( one ) => [ one.key, one.description.bg, one.description.en, one.values, one.since, one.source.row ] ),
            [ [ "1", "Първи", null, [ null ], null, 2 ], [ "2", "Втори", "Second", [ null ], null, 4 ] ] );
    } );

    it( "checks each entry as the sheet reader checks a row", () => {
        const { codeList, anomalies } = read( csv( [ HEADER,
            [ "E003", "Първи", "", "", "", "", "v1.5.28", "" ],
            [ "Е003", "Повторен", "", "", "", "", "", "" ],
            [ "...", "бележка", "", "", "", "", "", "" ],
            [ "К1", "Смесен Bulgarianски", "", "", "", "А1", "10.10.2023", "" ],
            [ "5", "Пети", "", "", "", "", "1.5.30", "1.5.2" ]
        ] ) );
        assert.deepEqual( codeList.entries.map( ( one ) => [ one.key, one.since ] ), [ [ "E003", "1.5.28" ], [ "K1", null ], [ "5", "1.5.30" ] ] );
        assert.deepEqual( anomalies.map( ( anomaly ) => [ anomaly.type, anomaly.level, anomaly.row ] ), [
            [ "look-alike-letter", "warning", 3 ], [ "duplicate-key", "blocking", 3 ],
            [ "look-alike-letter", "warning", 5 ], [ "mixed-script-word", "warning", 5 ], [ "date-instead-of-version", "warning", 5 ],
            [ "valid-until-before-since", "warning", 6 ],
            [ "look-alike-letter", "warning", 5 ],
            [ "skipped-rows", "warning", 4 ]
        ] );
        // A repeated key names both rows, so the repeat is not dropped without a word.
        assert.deepEqual( anomalies.find( ( anomaly ) => anomaly.type === "duplicate-key" ).details, { key: "E003", firstRow: 2, row: 3 } );
        // A code column folds as the sheet reader folds it, and its warning points at the file's own cell, column F, though
        // the list's column carries no position.
        assert.deepEqual( codeList.entries[ 1 ].values, [ "A1" ] );
        assert.deepEqual( anomalies.filter( ( anomaly ) => anomaly.type === "look-alike-letter" ).map( ( anomaly ) => [ anomaly.row, anomaly.column ] ),
            [ [ 3, 1 ], [ 5, 1 ], [ 5, 6 ] ] );
    } );

    it( "needs the spec it reads for", () => {
        assert.throws( () => readCodeListCsv( "key\r\n", {} ), TypeError );
    } );
} );
