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
 * The worker thread an upload is read in (plan 9b, Task 3). Everything that parses the file happens here, so the
 * parent can stop it at any moment: exceljs' `xlsx.load` cannot be interrupted, and on the parent's thread it would hold
 * the public site's event loop for as long as it ran. The parent bounds the time and the heap; this side bounds what an
 * archive may inflate to, which the heap limit cannot, since inflated bytes live in buffers outside the heap.
 *
 * Protocol: `workerData` is `{ bytes, spec, kind, fileName, maxInflatedBytes, catalogue }`, `bytes` a Uint8Array whose
 * buffer the parent transferred. The worker posts exactly one message: `{ result }`, `{ refused: reason, cause }` with
 * the cause's sentence or `null`, or `{ failed: { name, message, stack } }` for a fault that is not the file's.
 */

const path = require( "node:path" );
const { isMainThread, parentPort, workerData } = require( "node:worker_threads" );
const JSZip = require( "jszip" );
const { SaxesParser } = require( "saxes" );
const { ANOMALY_LEVEL, SPEC_KIND } = require( "@health-dev-portal/spec-model/kinds" );
const { createAnomaly } = require( "@health-dev-portal/spec-model/anomalies" );
const { itemKeys } = require( "@health-dev-portal/spec-model/differences" );
const { keyTypeOf } = require( "@health-dev-portal/spec-model/key-type" );
const { readCodeListSheet } = require( "#code-list-sheet" );
const { readCodeListCsv } = require( "#code-list-csv" );
const { CHANGE_NOTES_SHEET, MESSAGES_SHEET, importModuleWorkbook } = require( "#module-importer" );
const { INDEX_SHEET } = require( "#nomenclatures-importer" );
const { RULES_SHEET, importRulesWorkbook } = require( "#rules-importer" );
const { MAX_KEY_BYTES, REFUSAL, UploadRefusedError } = require( "#upload-limits" );

// The two readers are required where a workbook is read, not here: they load exceljs, which took 612 ms of a fresh
// worker's start (measured), and a CSV needs none of it.
const workbookReader = () => require( "#workbook-reader" );
const streamReader = () => require( "#stream-reader" );

// "PK\x03\x04", the local header every .xlsx opens with. A CSV cannot start with it: the bytes 0x03 and 0x04 are not
// text.
const ZIP_SIGNATURE = Buffer.from( [ 0x50, 0x4B, 0x03, 0x04 ] );
const WORKBOOK_PART = "xl/workbook.xml";
// The parts a reader parses as XML. A DTD is where external entities live, and no workbook needs one (Excel writes
// none), so one is refused before any parser sees it, as an XSD's is (xsd-reader.js). exceljs' parser, saxes, also
// refuses an entity it was not given (measured: "undefined entity", nothing fetched), but that is a library's
// behaviour, and the refusal here holds whatever a later version does. Matched anywhere in the name, as exceljs matches
// a part to route it (`xl/worksheets/sheet(\d+)[.]xml`, unanchored, in both its readers): anchored at the end, a part
// named `sheet9.xml.x` was parsed as a worksheet and never scanned (plan 9b's final review).
const XML_PART = /\.(?:xml|rels|vml)/i;
const DOCTYPE = Buffer.from( "<!DOCTYPE" );
const CODE_LIST_SHEET = /^CL[A-Z0-9]+$/;

/*
 * The blocking anomalies that come from reading, not from the content (plan 9b, "This plan's calls"): a missing sheet,
 * header or column, a structure that cannot be built, and a row or value the reader drops. What they share is that the
 * content check cannot find them again once the content is stored — the row is gone, misplaced or never read, or the
 * value was unreadable and is stored as none — so writing the version would hide the defect along with it. These are
 * the blocking types public-check-content.test.js classifies as the workbook's form or as dropped, the change notes'
 * aside, with the repeats the readers drop and the CSV's untitled column. A blocking anomaly the content check does find
 * again (a field without a tag, an unknown code list) is saved with the version, and stops it being submitted.
 */
const READING_BLOCKERS = Object.freeze( new Set( [
    "missing-sheet", "missing-header-row", "missing-column", "untitled-column", "ambiguous-sheet", "message-without-sheet",
    "depth-jump", "attribute-without-field", "missing-name", "invalid-requirement", "invalid-cardinality",
    "malformed-message-code", "malformed-rule-id",
    "duplicate-message", "duplicate-condition", "duplicate-rule", "duplicate-key"
] ) );

// An upload does not read the change notes (plan 9b): the changelog is the portal's, and a development version has no
// number. So their findings — the sheet missing, no version heading, a file name that disagrees — say nothing about
// what the upload would write, and none of them may block it. The rules' workbook names the sheet as a module's does.
const aboutChangeNotes = ( anomaly ) => ( anomaly.sheet !== null && anomaly.sheet.trim() === CHANGE_NOTES_SHEET )
    || ( anomaly.type === "missing-sheet" && anomaly.details.sheet === CHANGE_NOTES_SHEET )
    || anomaly.type === "missing-version" || anomaly.type === "version-mismatch";

const refused = ( reason, cause ) => new UploadRefusedError( reason, cause === undefined ? undefined : { cause: cause } );

// No PostgreSQL text column can hold U+0000 (SQLSTATE 22021), and the decoder takes byte 0x00 as text, as exceljs takes a workbook's
// `_x0000_`: a file that carried one checked clean, and its load was a 500 on PostgreSQL alone (plan 9b's final review, I3).
const NUL = String.fromCharCode( 0 );
const holdsNul = () => refused( REFUSAL.FORMAT, new SyntaxError( "The file's text holds U+0000, which no text column can store." ) );

// Every string of what a workbook read as, its keys as well, walked without recursion: a module's element tree can be as deep as its
// file makes it.
function hasNul( root ) {
    const stack = [ root ];
    while ( stack.length > 0 ) {
        const value = stack.pop();
        if ( typeof value === "string" ) {
            if ( value.includes( NUL ) ) {
                return true;
            }
        } else if ( value !== null && typeof value === "object" ) {
            for ( const key of Object.keys( value ) ) {
                if ( key.includes( NUL ) ) {
                    return true;
                }
                stack.push( value[ key ] );
            }
        }
    }
    return false;
}

// An item's key goes into two PostgreSQL indexes, whose rows are bounded (`MAX_KEY_BYTES`): one longer was a 500 at the load. Keyed as the
// data layer keys a version, by the model's own `itemKeys`, so that what is bounded is what is stored.
function checkKeys( kind, version ) {
    for ( const [ key, item ] of itemKeys( kind, version ) ) {
        const bytes = Buffer.byteLength( key );
        if ( bytes > MAX_KEY_BYTES ) {
            throw refused( REFUSAL.FORMAT, new RangeError( `A ${ item.kind }'s key is longer than ${ MAX_KEY_BYTES } bytes: ${ bytes }.` ) );
        }
    }
}

// The extension says what the file claims to be, and the first bytes whether it is: a CSV renamed .xlsx, or a workbook
// renamed .csv, is neither.
function formatOf( bytes, fileName ) {
    const extension = path.extname( fileName ).toLowerCase();
    const zipped = bytes.length >= ZIP_SIGNATURE.length && bytes.subarray( 0, ZIP_SIGNATURE.length ).equals( ZIP_SIGNATURE );
    if ( extension === ".xlsx" && zipped ) {
        return "xlsx";
    }
    if ( extension === ".csv" && !zipped ) {
        return "csv";
    }
    throw refused( REFUSAL.FORMAT );
}

// Inflates one part only to count and scan it; nothing is kept. The count is of the bytes jszip actually produces, not of
// the sizes the archive declares, which a crafted one understates (`withLyingSize`). Stopping at the limit means a
// bomb never inflates further than the limit, one chunk at most.
function inflatePart( entry, budget ) {
    const scan = XML_PART.test( entry.name );
    return new Promise( ( resolve, reject ) => {
        let tail = Buffer.alloc( 0 );
        const stream = entry.internalStream( "nodebuffer" );
        const stop = ( error ) => {
            stream.pause();
            reject( error );
        };
        stream.on( "data", ( chunk ) => {
            budget.inflated += chunk.length;
            if ( budget.inflated > budget.max ) {
                stop( refused( REFUSAL.INFLATED ) );
                return;
            }
            // A DOCTYPE split across two chunks is found too: the last bytes of one are searched with the first of the next.
            if ( scan && ( chunk.includes( DOCTYPE ) || Buffer.concat( [ tail, chunk.subarray( 0, DOCTYPE.length - 1 ) ] ).includes( DOCTYPE ) ) ) {
                stop( refused( REFUSAL.FORMAT, new SyntaxError( `${ entry.name } declares a DOCTYPE.` ) ) );
                return;
            }
            tail = Buffer.concat( [ tail, chunk.subarray( -( DOCTYPE.length - 1 ) ) ] ).subarray( -( DOCTYPE.length - 1 ) );
        } );
        stream.on( "error", ( error ) => stop( refused( REFUSAL.FORMAT, error ) ) );
        stream.on( "end", resolve );
        stream.resume();
    } );
}

// Every part, before a reader sees any: exceljs inflates them all into memory at once, so the count must come first.
async function checkArchive( bytes, maxInflatedBytes ) {
    let zip;
    try {
        zip = await JSZip.loadAsync( bytes );
    } catch ( error ) {
        throw refused( REFUSAL.FORMAT, error );
    }
    const budget = { inflated: 0, max: maxInflatedBytes };
    for ( const entry of Object.values( zip.files ) ) {
        if ( !entry.dir ) {
            await inflatePart( entry, budget );
        }
    }
    return zip;
}

const localName = ( name ) => name.replace( /^[^:]*:/, "" );

// The sheets' names, from the workbook part, before either reader runs: a code list's workbook of several sheets, or a
// file of another spec, is refused without paying for the read — the nomenclatures workbook would take 751 MB in the full
// reader (design record §5.7).
async function sheetNames( zip ) {
    const part = zip.file( WORKBOOK_PART );
    if ( !part ) {
        throw refused( REFUSAL.FORMAT, new Error( `The archive has no ${ WORKBOOK_PART }: it is not a workbook.` ) );
    }
    const names = [];
    const parser = new SaxesParser( { xmlns: false } );
    parser.on( "opentag", ( tag ) => {
        if ( localName( tag.name ) === "sheet" && typeof tag.attributes.name === "string" ) {
            names.push( tag.attributes.name );
        }
    } );
    try {
        parser.write( await part.async( "string" ) ).close();
    } catch ( error ) {
        throw refused( REFUSAL.FORMAT, error );
    }
    return names;
}

// What a workbook is, by the sheets that make each kind; `null` when it is none of them, and the importer then reports
// what it misses.
function kindOf( names ) {
    const trimmed = names.map( ( name ) => name.trim() );
    if ( trimmed.includes( MESSAGES_SHEET ) ) {
        return SPEC_KIND.MODULE;
    }
    if ( trimmed.includes( RULES_SHEET ) ) {
        return SPEC_KIND.RULES;
    }
    if ( trimmed.includes( INDEX_SHEET ) ) {
        return SPEC_KIND.NOMENCLATURES;
    }
    return trimmed.length === 1 && CODE_LIST_SHEET.test( trimmed[ 0 ] ) ? SPEC_KIND.CODE_LIST : null;
}

function checkSheets( names, input ) {
    if ( input.kind === SPEC_KIND.CODE_LIST ) {
        if ( names.length > 1 ) {
            throw refused( REFUSAL.SHEETS );
        }
        // A list's ID is its sheet's name (readCodeListSheet); another list's sheet would replace this list's entries.
        if ( names.length === 1 && names[ 0 ].trim() !== input.spec ) {
            throw refused( REFUSAL.SPEC );
        }
        return;
    }
    const kind = kindOf( names );
    if ( kind !== null && kind !== input.kind ) {
        throw refused( REFUSAL.SPEC );
    }
}

// Only what the reader throws is the file's fault: a fault in a pure stage after it surfaces as itself (final review
// of plan 2, set-importer.js).
async function reading( read ) {
    try {
        return await read();
    } catch ( error ) {
        throw refused( REFUSAL.FORMAT, error );
    }
}

async function readSpecWorkbook( bytes, input ) {
    const { readWorkbook } = workbookReader();
    const workbook = await reading( () => readWorkbook( bytes ) );
    const read = input.kind === SPEC_KIND.MODULE
        ? importModuleWorkbook( workbook, { spec: input.spec, fileName: input.fileName, catalogue: input.catalogue || undefined } )
        : importRulesWorkbook( workbook, { fileName: input.fileName } );
    return { version: read.version, anomalies: read.anomalies.filter( ( anomaly ) => !aboutChangeNotes( anomaly ) ) };
}

// A code list's version carries what the file carries and nothing else; a field it leaves out is absent, never null, so
// that the caller takes it from the development version rather than clearing it (plan 9b, Task 4).
const codeListVersion = ( spec, list ) => ( {
    kind: SPEC_KIND.CODE_LIST,
    spec: spec,
    version: null,
    list: { ...list, keyType: keyTypeOf( list.entries.map( ( entry ) => entry.key ) ) }
} );

async function readListSheet( bytes, input ) {
    const { streamSheets } = streamReader();
    const sheets = await reading( async () => {
        const read = [];
        for await ( const sheet of streamSheets( bytes ) ) {
            read.push( sheet );
        }
        return read;
    } );
    if ( sheets.length === 0 ) {
        return { version: codeListVersion( input.spec, { id: input.spec, columns: [], entries: [] } ),
            anomalies: [ createAnomaly( "missing-sheet", {}, { sheet: input.spec } ) ] };
    }
    if ( sheets.length > 1 ) {
        throw refused( REFUSAL.SHEETS );
    }
    const { codeList, anomalies } = readCodeListSheet( sheets[ 0 ] );
    // The sheet carries the list's Bulgarian name when it has a title row, and its notes; the index sheet that carries
    // the status, flags and remark is not in the file, and no sheet has an English name.
    const list = { id: codeList.id, ...( codeList.name.bg === null ? {} : { name: { bg: codeList.name.bg } } ), notes: codeList.notes,
        columns: codeList.columns, entries: codeList.entries, source: codeList.source };
    return { version: codeListVersion( input.spec, list ), anomalies: anomalies };
}

function readListCsv( bytes, input ) {
    let text;
    try {
        // Fatal, so that a file in Windows-1251 is refused rather than read as replacement characters. A UTF-8 byte order
        // mark is taken off here.
        text = new TextDecoder( "utf-8", { fatal: true } ).decode( bytes );
    } catch ( error ) {
        throw refused( REFUSAL.ENCODING, error );
    }
    // The whole text, before it is parsed: a key, a title, a cell, or a field no title names.
    if ( text.includes( NUL ) ) {
        throw holdsNul();
    }
    const { codeList, anomalies } = readCodeListCsv( text, { spec: input.spec } );
    return { version: codeListVersion( input.spec, codeList ), anomalies: anomalies };
}

/**
 * Reads an upload on the worker's thread: the checks in order of cost, then the read. Not exported: the parent reaches
 * it only through the worker, where the limits hold.
 *
 * @method
 * @param {{bytes: Uint8Array, spec: string, kind: string, fileName: string, maxInflatedBytes: number, catalogue: Object|null}} input
 * @returns {Promise<{version: Object, anomalies: import( "@health-dev-portal/spec-model/definitions" ).Anomaly[], readBlocking: boolean}>}
 * @throws {UploadRefusedError} For every reason but `size`, `time` and `memory`, which the parent finds.
 * @private
 */
async function readInput( input ) {
    // A Buffer, not the Uint8Array the transfer gives: the readers take anything else for a file path.
    const bytes = Buffer.from( input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength );
    let read;
    if ( formatOf( bytes, input.fileName ) === "csv" ) {
        if ( input.kind !== SPEC_KIND.CODE_LIST ) {
            throw refused( REFUSAL.SPEC );
        }
        read = readListCsv( bytes, input );
    } else {
        checkSheets( await sheetNames( await checkArchive( bytes, input.maxInflatedBytes ) ), input );
        read = input.kind === SPEC_KIND.CODE_LIST ? await readListSheet( bytes, input ) : await readSpecWorkbook( bytes, input );
        // What was read, the anomalies with it: they carry a dropped cell's value, and they reach the screen.
        if ( hasNul( read.version ) || hasNul( read.anomalies ) ) {
            throw holdsNul();
        }
    }
    checkKeys( input.kind, read.version );
    return {
        version: read.version,
        anomalies: read.anomalies,
        readBlocking: read.anomalies.some( ( anomaly ) => anomaly.level === ANOMALY_LEVEL.BLOCKING && READING_BLOCKERS.has( anomaly.type ) )
    };
}

if ( !isMainThread && parentPort ) {
    readInput( workerData ).then( ( result ) => parentPort.postMessage( { result: result } ), ( error ) => {
        // A refusal crosses as its reason and its cause's sentence, and the parent raises it as itself; anything else as
        // plain fields, since an error's own properties do not survive the copy.
        parentPort.postMessage( error instanceof UploadRefusedError
            ? { refused: error.reason, cause: error.cause ? String( error.cause.message || error.cause ) : null }
            : { failed: { name: error && error.name, message: error && error.message, stack: error && error.stack } } );
    } );
}
