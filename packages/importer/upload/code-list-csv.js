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
 * A code list read from CSV in the portal's own download layout (`codeListCsv`, spec-model downloads.js; Boris,
 * 2026-11-20), so that a list downloaded from the public site and uploaded unchanged changes nothing. The parser is
 * written here, to RFC 4180, rather than taken as a dependency (plan 9b: no new dependency).
 *
 * What the layout carries is read back exactly: every entry's key, texts, list-specific values and versions, and the
 * list-specific columns' titles in order. What it does not carry — the list's name, notes, status, flags and remark, and
 * where the list keeps each of its columns — is not in the result at all, so a caller cannot mistake "not in the file"
 * for "empty".
 */

const { createAnomaly } = require( "@health-dev-portal/spec-model/anomalies" );
const { compareVersions, isUsableKey, listRows, parseVersionCell, readVersionCell } = require( "#cells" );
const { foldCodeColumns } = require( "#code-list-sheet" );
const { findMixedScriptWords, foldCode } = require( "#scripts" );
const { REFUSAL, UploadRefusedError } = require( "#upload-limits" );

// Written as a code point: the character itself is invisible, and an editor may drop it.
const BOM = String.fromCharCode( 0xFEFF );
const QUOTE = 0x22;
const COMMA = 0x2C;
const CR = 0x0D;
const LF = 0x0A;

// The download's own titles; every other title is one of the list's columns. Each is found by its title, so a missing
// one is named, rather than every title after it read one place out.
const KEY = "key";
const TITLES = Object.freeze( [ KEY, "description_bg", "description_en", "display_bg", "display_en", "since", "valid_until" ] );
// The layout's titles that `codeListCsv` writes after the list's own columns.
const AFTER_COLUMNS = new Set( [ "since", "valid_until" ] );

// What `codeListCsv` prefixes with an apostrophe, so that no spreadsheet runs the field as a formula (OWASP, CSV
// injection): a field that starts with one of these, or with apostrophes before one. One apostrophe is taken off again
// only there: anywhere else it is the field's own. Before the writer escaped the second form, `'=x` of the list's own
// read back as `=x` (CodeRabbit on PR 11). A file downloaded before then reads as it did but for a field starting with two
// apostrophes or more before one of these; no text of the public lists' 59,356 entries starts with an apostrophe at all.
const ESCAPED_FORMULA = /^'+[=+\-@\t\r]/;

// The download writes a version as the model holds it, without the `v`; the template writes `v1.5.28`. Both are
// canonical here, so a downloaded list reads back with no warning.
const MODEL_VERSION = /^\d+\.\d+\.\d+$/;

const syntaxError = ( problem ) => new UploadRefusedError( REFUSAL.FORMAT, { cause: new SyntaxError( `The CSV is broken: ${ problem }.` ) } );

/**
 * Splits CSV text into records of fields (RFC 4180): fields separated by commas, records by CRLF — or LF or CR alone, as
 * other tools write them; a quoted field may hold commas, line breaks and `""` for a quote. A final line break starts no
 * record. A quote inside an unquoted field is kept as text, as spreadsheets read it.
 *
 * @param {string} text
 * @returns {string[][]}
 * @throws {UploadRefusedError} `format`, for a quoted field that never closes or is followed by text.
 */
function parseRecords( text ) {
    const records = [];
    const length = text.length;
    let record = [];
    let at = 0;
    while ( true ) {
        if ( text.charCodeAt( at ) === QUOTE ) {
            let value = "";
            let from = at + 1;
            while ( true ) {
                const close = text.indexOf( "\"", from );
                if ( close < 0 ) {
                    // Without this, the rest of the file would read as one field, and every later entry would be lost.
                    throw syntaxError( `a quoted field from character ${ at } never closes` );
                }
                if ( text.charCodeAt( close + 1 ) === QUOTE ) {
                    value += text.slice( from, close + 1 );
                    from = close + 2;
                    continue;
                }
                value += text.slice( from, close );
                at = close + 1;
                break;
            }
            const next = text.charCodeAt( at );
            if ( at < length && next !== COMMA && next !== CR && next !== LF ) {
                throw syntaxError( `text follows a closing quote at character ${ at }` );
            }
            record.push( value );
        } else {
            let end = at;
            while ( end < length ) {
                const code = text.charCodeAt( end );
                if ( code === COMMA || code === CR || code === LF ) {
                    break;
                }
                end++;
            }
            record.push( text.slice( at, end ) );
            at = end;
        }
        if ( at >= length ) {
            records.push( record );
            return records;
        }
        if ( text.charCodeAt( at ) === COMMA ) {
            at++;
            continue;
        }
        at += text.charCodeAt( at ) === CR && text.charCodeAt( at + 1 ) === LF ? 2 : 1;
        records.push( record );
        record = [];
        if ( at >= length ) {
            return records;
        }
    }
}

// A field as the model holds it: the download's formula escape taken off, and a line break inside it as LF, as the sheet
// reader reads a cell — so a file whose line ends a tool turned into CRLF still reads back to the same texts.
const fieldValue = ( field ) => ( ESCAPED_FORMULA.test( field ) ? field.slice( 1 ) : field ).replace( /\r\n?/g, "\n" );

const isBlank = ( fields ) => fields.every( ( field ) => field === "" );

// Where each of the download's titles is, and the list's own columns: every other titled field, in order, with the
// place it has in this file. That place is only for reading the file — taking each value, and pointing an anomaly at
// its cell — and never reaches the list (see readCodeListCsv). A title the layout needs and the header lacks blocks,
// since no entry could then be read whole.
function readHeader( titles, spec, anomalies ) {
    const at = new Map();
    // The layout's titles before the list's columns are found by their first place, and those after them by their last, as the download
    // writes them: a column of the list titled `since` came before the layout's own, and taken for it, each entry's version read as the
    // column's value and the value as its version, with no anomaly (CodeRabbit on PR 11).
    titles.forEach( ( title, index ) => {
        if ( title !== "" && ( AFTER_COLUMNS.has( title ) || !at.has( title ) ) ) {
            at.set( title, index );
        }
    } );
    const missing = TITLES.filter( ( title ) => !at.has( title ) );
    anomalies.push( ...missing.map( ( title ) => createAnomaly( "missing-column", { sheet: spec, row: 1 }, { column: title } ) ) );
    if ( missing.length ) {
        return null;
    }
    const claimed = new Set( TITLES.map( ( title ) => at.get( title ) ) );
    return {
        at: at,
        columns: titles.map( ( title, index ) => ( { title: title, column: index + 1 } ) )
            .filter( ( column ) => column.title !== "" && !claimed.has( column.column - 1 ) )
    };
}

// A value no title names would be dropped without a word, so each such column is reported, once, at its first value. A
// spreadsheet that saved one cell beyond the last column pads every record with empty fields, which say nothing.
function untitledValues( records, titles, spec, anomalies ) {
    const reported = new Set();
    records.forEach( ( fields, index ) => {
        fields.forEach( ( field, column ) => {
            const titled = column < titles.length && titles[ column ] !== "";
            if ( field !== "" && !titled && !reported.has( column ) ) {
                reported.add( column );
                anomalies.push( createAnomaly( "untitled-column", { sheet: spec, row: index + 2, column: column + 1 }, { column: column + 1, row: index + 2 } ) );
            }
        } );
    } );
}

// Like the sheet reader's version cell, except that the download's own form, `1.5.28`, is not reported as lenient. Only
// what the sheet reader takes for a version is: a date such as 10.10.2023 has three numbers too, and is still a date.
const readVersion = ( text, source, anomalies ) => {
    const { version, form } = parseVersionCell( text );
    return form === "lenient" && MODEL_VERSION.test( text ) ? version : readVersionCell( text, source, anomalies );
};

/**
 * Reads a code list from CSV in the portal's download layout (`codeListCsv`): UTF-8 text, a byte order mark optional,
 * the header `key, description_bg, description_en, display_bg, display_en, <the list's columns>, since, valid_until`,
 * and one entry per record. The header must open with `key`; the other titles are found by name, and every title that
 * is not one of them is a list's column, in the header's order. It is `codeListCsv`'s exact inverse for every field the
 * layout carries:
 *
 * - an empty field is `null`, and any other is its text, untrimmed except for the key;
 * - a list's column is its title alone: `{ title }`, with no `column`. Its position is not carried, since the download
 *   writes every list's columns straight after `display_en`, wherever the list keeps them (43 of the 183 lists of 1.5.33
 *   keep them elsewhere). The loader takes each column's position from the development version, by title (plan 9b,
 *   Task 4); a position read from the file would report every such column as changed after a round trip that changed
 *   nothing. An anomaly still names the file's own cell;
 * - a field the download escaped with an apostrophe (one starting `=`, `+`, `-`, `@`, a tab or a carriage return, or
 *   apostrophes before one) has that apostrophe taken off, and reads back whole: `'=x` of the list's own is written
 *   `''=x`. A file downloaded before that escape reads as it did, but for a field starting with two apostrophes or more
 *   before one of those, which loses one; none of the public lists' texts starts with an apostrophe;
 * - a line break inside a field reads as LF, as a cell's does.
 *
 * Each entry is checked as the sheet reader checks a row, with the same anomalies: a key that is not usable is skipped
 * (`skipped-rows`), look-alike letters in a key or a code column are folded, a repeated key is reported and its row not
 * taken (`duplicate-key`), and a version in another form is reported. A header without the layout's titles
 * (`missing-header-row`, `missing-column`) gives no entries, and a value in a column with no title is reported
 * (`untitled-column`). Rows are the records' numbers, the header being row 1, as a spreadsheet numbers them.
 *
 * The list's ID is the spec's: a CSV names no list. Its name, notes, status, flags, remark and key type, and its
 * columns' positions, are not set, since the layout does not carry them.
 *
 * @method
 * @param {string} text
 * @param {{spec: string}} options `spec` is the list's ID, e.g. `CL009`; the anomalies name it as their sheet.
 * @returns {{codeList: {id: string, columns: Array<{title: string}>,
 *     entries: import( "@health-dev-portal/spec-model/definitions" ).CodeListEntry[], source: {sheet: string, row: number}},
 *     anomalies: import( "@health-dev-portal/spec-model/definitions" ).Anomaly[]}}
 * @throws {TypeError} When no spec is given.
 * @throws {UploadRefusedError} `format`, when the text is not CSV: a quoted field that never closes, or text after one.
 * @public
 */
module.exports.readCodeListCsv = ( text, options ) => {
    if ( !options || typeof options.spec !== "string" || options.spec === "" ) {
        throw new TypeError( "readCodeListCsv needs options.spec, the list's ID." );
    }
    const spec = options.spec;
    const anomalies = [];
    const records = parseRecords( text.startsWith( BOM ) ? text.slice( BOM.length ) : text );
    const codeList = { id: spec, columns: [], entries: [], source: { sheet: spec, row: 1 } };
    const titles = records[ 0 ].map( ( field ) => fieldValue( field ).trim() );
    // The download's first title is the key's; a file that opens with anything else has no header, as a sheet without
    // `Key` in column A has none.
    if ( titles[ 0 ] !== KEY ) {
        anomalies.push( createAnomaly( "missing-header-row", { sheet: spec } ) );
        return { codeList: codeList, anomalies: anomalies };
    }
    const header = readHeader( titles, spec, anomalies );
    if ( !header ) {
        return { codeList: codeList, anomalies: anomalies };
    }
    codeList.columns = header.columns.map( ( column ) => ( { title: column.title } ) );
    const body = records.slice( 1 );
    untitledValues( body, titles, spec, anomalies );

    const place = ( title ) => header.at.get( title );
    const skipped = [];
    const firstRows = new Map();
    body.forEach( ( raw, index ) => {
        if ( isBlank( raw ) ) {
            return;
        }
        const row = index + 2;
        // A record shorter than the header, as some tools write one whose last fields are empty, reads them as empty.
        const field = ( at ) => ( at < raw.length ? fieldValue( raw[ at ] ) : "" );
        const at = ( column ) => ( { sheet: spec, row: row, column: column + 1 } );
        const keyText = field( place( KEY ) ).trim();
        if ( !isUsableKey( keyText ) ) {
            skipped.push( row );
            return;
        }
        const key = foldCode( keyText, at( place( KEY ) ), anomalies );
        const repeated = firstRows.has( key );
        if ( repeated ) {
            anomalies.push( createAnomaly( "duplicate-key", { sheet: spec, row: row }, { key: key, firstRow: firstRows.get( key ), row: row } ) );
        } else {
            firstRows.set( key, row );
        }
        const text = ( title ) => {
            const value = field( place( title ) ) || null;
            for ( const word of value ? findMixedScriptWords( value ) : [] ) {
                anomalies.push( createAnomaly( "mixed-script-word", at( place( title ) ), { word: word } ) );
            }
            return value;
        };
        const version = ( title ) => {
            const value = field( place( title ) ).trim();
            return value === "" ? null : readVersion( value, at( place( title ) ), anomalies );
        };
        const entry = {
            key: key,
            description: { bg: text( "description_bg" ), en: text( "description_en" ) },
            display: { bg: text( "display_bg" ), en: text( "display_en" ) },
            values: header.columns.map( ( column ) => field( column.column - 1 ) || null ),
            since: version( "since" ),
            validUntil: version( "valid_until" ),
            source: { sheet: spec, row: row }
        };
        if ( entry.since && entry.validUntil && compareVersions( entry.validUntil, entry.since ) < 0 ) {
            anomalies.push( createAnomaly( "valid-until-before-since", { sheet: spec, row: row }, { since: entry.since, validUntil: entry.validUntil } ) );
        }
        // As in the sheet reader: a repeat is checked like any row, but the first entry under the key stands, and the
        // repeat's anomaly blocks the upload, so nothing is written without it (plan 9b).
        if ( !repeated ) {
            codeList.entries.push( entry );
        }
    } );
    // The file's places, not the list's columns: foldCodeColumns uses a column's number only to point its warning at a
    // cell, and the cell is the file's.
    foldCodeColumns( { name: spec }, header.columns, codeList.entries, anomalies );
    if ( skipped.length ) {
        anomalies.push( createAnomaly( "skipped-rows", { sheet: spec, row: skipped[ 0 ] }, { count: skipped.length, rows: listRows( skipped ) } ) );
    }
    return { codeList: codeList, anomalies: anomalies };
};
