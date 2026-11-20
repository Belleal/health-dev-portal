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
 * Files an upload test sends that no real workbook is (plan 9b, Task 6): archives built byte by byte with Node's own
 * zlib, so the portal needs neither exceljs nor jszip, which are the importer's. The importer reads the workbook part
 * and counts what every part inflates to before any reader runs, so a few parts are all a refusal needs.
 */

const zlib = require( "node:zlib" );

// The zip format's fixed fields (APPNOTE 6.3.10, §4.3.7, §4.3.12, §4.3.16), every one little-endian.
const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_DIRECTORY = 0x06054b50;
const VERSION = 20;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
// 1 January 1980, the format's first day, as an MS-DOS date: a fixed date keeps the bytes the same from run to run.
const DOS_DATE = 0x21;

/**
 * An archive of the given parts, each deflated, with its true sizes declared.
 *
 * @method
 * @param {Object<string, string|Buffer>} parts By name; text is written as UTF-8.
 * @returns {Buffer}
 * @public
 */
module.exports.zipOf = ( parts ) => {
    const pieces = [];
    const directory = [];
    let offset = 0;
    for ( const [ name, content ] of Object.entries( parts ) ) {
        const data = Buffer.isBuffer( content ) ? content : Buffer.from( content, "utf8" );
        const deflated = zlib.deflateRawSync( data );
        const nameBytes = Buffer.from( name, "utf8" );
        const crc = zlib.crc32( data );
        const local = Buffer.alloc( 30 );
        local.writeUInt32LE( LOCAL_HEADER, 0 );
        local.writeUInt16LE( VERSION, 4 );
        local.writeUInt16LE( UTF8_NAMES, 6 );
        local.writeUInt16LE( DEFLATE, 8 );
        local.writeUInt16LE( DOS_DATE, 12 );
        local.writeUInt32LE( crc, 14 );
        local.writeUInt32LE( deflated.length, 18 );
        local.writeUInt32LE( data.length, 22 );
        local.writeUInt16LE( nameBytes.length, 26 );
        const central = Buffer.alloc( 46 );
        central.writeUInt32LE( CENTRAL_HEADER, 0 );
        central.writeUInt16LE( VERSION, 4 );
        central.writeUInt16LE( VERSION, 6 );
        central.writeUInt16LE( UTF8_NAMES, 8 );
        central.writeUInt16LE( DEFLATE, 10 );
        central.writeUInt16LE( DOS_DATE, 14 );
        central.writeUInt32LE( crc, 16 );
        central.writeUInt32LE( deflated.length, 20 );
        central.writeUInt32LE( data.length, 24 );
        central.writeUInt16LE( nameBytes.length, 28 );
        central.writeUInt32LE( offset, 42 );
        pieces.push( local, nameBytes, deflated );
        directory.push( central, nameBytes );
        offset += local.length + nameBytes.length + deflated.length;
    }
    const central = Buffer.concat( directory );
    const end = Buffer.alloc( 22 );
    end.writeUInt32LE( END_OF_DIRECTORY, 0 );
    end.writeUInt16LE( Object.keys( parts ).length, 8 );
    end.writeUInt16LE( Object.keys( parts ).length, 10 );
    end.writeUInt32LE( central.length, 12 );
    end.writeUInt32LE( offset, 16 );
    return Buffer.concat( [ ...pieces, central, end ] );
};

/**
 * The workbook part of a workbook whose sheets have these names, and nothing else a reader would need: the importer
 * decides from it alone whether a code list's file is of another list.
 *
 * @method
 * @param {string[]} sheets
 * @returns {string}
 * @public
 */
module.exports.workbookPart = ( sheets ) => "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
    + "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>"
    + sheets.map( ( name, index ) => `<sheet name="${ name }" sheetId="${ index + 1 }" r:id="rId${ index + 1 }"/>` ).join( "" ) + "</sheets></workbook>";
