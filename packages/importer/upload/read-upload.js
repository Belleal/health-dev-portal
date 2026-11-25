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
 * Reading an upload (design record §10.1: uploads are hostile input, even from staff; plan 9b, Task 3). The file is
 * read in a worker thread, under four limits: its size, checked here before the worker starts; what its archive
 * inflates to, counted in the worker as it inflates; the time, after which the worker is stopped; and the worker's
 * heap. Nothing here parses the file, so the event loop that serves the public site is never held by a read.
 */

const path = require( "node:path" );
const { Worker } = require( "node:worker_threads" );
const { SPEC_KIND } = require( "@health-dev-portal/spec-model/kinds" );
const { readCodeListCsv } = require( "#code-list-csv" );
const { DEFAULT_LIMITS, MAX_KEY_BYTES, REFUSAL, UploadRefusedError } = require( "#upload-limits" );

const WORKER = path.join( __dirname, "worker.js" );
const KINDS = Object.freeze( new Set( [ SPEC_KIND.MODULE, SPEC_KIND.RULES, SPEC_KIND.CODE_LIST ] ) );

module.exports.DEFAULT_LIMITS = DEFAULT_LIMITS;
module.exports.MAX_KEY_BYTES = MAX_KEY_BYTES;
module.exports.REFUSAL = REFUSAL;
module.exports.UploadRefusedError = UploadRefusedError;
module.exports.readCodeListCsv = readCodeListCsv;

/**
 * @typedef {Object} UploadRead What an upload reads as.
 * @property {Object} version The importer's version object. A module's or the rules' is the importers' own. A code
 *     list's is `{ kind, spec, version: null, list }` whose `list` holds only what the file carries, every other field
 *     absent rather than `null`, so that it is taken from the development version, never cleared:
 *     - from CSV: `id` (the spec's), `columns` as `{ title }` alone, `entries`, `source`, and `keyType`, derived from the
 *       keys. A column's position is not carried, since the download writes every list's columns in the same place;
 *       the loader takes it from the development version, by title;
 *     - from a one-sheet workbook: the same, with each column's position in its sheet (`{ title, column }`), `notes`,
 *       and `name: { bg }` when the sheet has a title row.
 *     The list's status, `dynamic`, `visibility`, `remark` and English name are never in it: the nomenclatures' index
 *     sheet carries them, and no single-list file does.
 * @property {import( "@health-dev-portal/spec-model/definitions" ).Anomaly[]} anomalies The reader's and the importer's,
 *     except the change notes': an upload does not read them (plan 9b).
 * @property {boolean} readBlocking `true` when a blocking anomaly came from reading — a missing sheet, header or column,
 *     a structure that cannot be built, or a row or value the reader drops, such as a repeated key's — so the caller
 *     writes nothing: stored, the version could not show the anomaly again.
 */

// The longest delay setTimeout keeps: past it, Node fires after 1 ms, and every read would be refused for its time.
const LONGEST_TIMEOUT = 2147483647;

const checkLimits = ( limits ) => {
    for ( const name of Object.keys( DEFAULT_LIMITS ) ) {
        if ( typeof limits[ name ] !== "number" || !Number.isFinite( limits[ name ] ) || limits[ name ] <= 0 ) {
            throw new TypeError( `The upload limit ${ name } must be a positive number.` );
        }
    }
    if ( limits.timeoutMs > LONGEST_TIMEOUT ) {
        throw new TypeError( `The upload limit timeoutMs must be at most ${ LONGEST_TIMEOUT } ms.` );
    }
    return limits;
};

/**
 * Reads an uploaded file into a version, in a worker, under limits. A module's or the rules' workbook is read whole,
 * with its tab colours; a code list is read from CSV in the download layout (`readCodeListCsv`) or from a workbook of
 * its one sheet, streamed. Formulas are never run (their cached values are read) and no external entity is resolved:
 * an XML part that declares a DOCTYPE is refused. Text no database column can store is refused as `format` too: U+0000
 * anywhere in what is read, a CSV's whole text or a workbook's decoded strings, and an item's key longer than
 * `MAX_KEY_BYTES`.
 *
 * @method
 * @param {Buffer|Uint8Array} bytes The file. It is copied for the worker, so the caller's buffer stays as it was.
 * @param {{spec: string, kind: string, fileName: string, limits?: Partial<import( "#upload-limits" ).UploadLimits>,
 *     catalogue?: import( "@health-dev-portal/spec-model/definitions" ).BlueprintCatalogue}} options
 *     `kind` is the spec's: `module`, `rules` or `code-list`. `fileName` is the upload's, whose extension (`.xlsx`, or
 *     `.csv` for a code list) says which format the bytes must be. `limits` default to `DEFAULT_LIMITS`, one by one.
 *     `catalogue` binds a module's groups to blueprints, as `importModuleWorkbook`'s does.
 * @returns {Promise<UploadRead>}
 * @throws {TypeError} For bytes that are not a buffer, a missing spec or file name, a kind that cannot be uploaded (the
 *     nomenclatures' whole workbook is a migration input only), or a limit that is not a positive number, or a
 *     timeout longer than setTimeout keeps (2,147,483,647 ms).
 * @throws {UploadRefusedError} When the upload is refused, with one of `REFUSAL` as its `reason`, and the worker's
 *     sentence as its `cause` where there is one; nothing was read.
 * @throws {Error} A fault in the reader that is not the file's, with the worker's message and stack.
 * @public
 */
module.exports.readUpload = async ( bytes, options ) => {
    if ( !( bytes instanceof Uint8Array ) ) {
        throw new TypeError( "readUpload needs the file's bytes as a Buffer or a Uint8Array." );
    }
    if ( !options || typeof options.spec !== "string" || options.spec === "" || typeof options.fileName !== "string" ) {
        throw new TypeError( "readUpload needs options.spec and options.fileName." );
    }
    if ( !KINDS.has( options.kind ) ) {
        throw new TypeError( `A ${ options.kind } spec cannot be uploaded into.` );
    }
    const limits = checkLimits( { ...DEFAULT_LIMITS, ...options.limits } );
    if ( bytes.length > limits.maxBytes ) {
        throw new UploadRefusedError( REFUSAL.SIZE );
    }
    // A copy of exactly the file's bytes, whose buffer is then moved to the worker rather than copied again. Transferring
    // the caller's own would empty it under them, and a small Buffer shares Node's pool, so its whole buffer would carry
    // other requests' bytes into the worker.
    const copy = new Uint8Array( bytes );
    return new Promise( ( resolve, reject ) => {
        const worker = new Worker( WORKER, {
            workerData: { bytes: copy, spec: options.spec, kind: options.kind, fileName: options.fileName, maxInflatedBytes: limits.maxInflatedBytes,
                catalogue: options.catalogue || null },
            transferList: [ copy.buffer ],
            resourceLimits: { maxOldGenerationSizeMb: limits.maxMemoryMb }
        } );
        let settled = false;
        const settle = ( outcome ) => {
            if ( settled ) {
                return;
            }
            settled = true;
            clearTimeout( timer );
            outcome();
            // Whatever ended the read, the worker goes with it: a stopped read frees its memory at once.
            worker.terminate().catch( () => {} );
        };
        // The worker's cause, jszip's or the parser's sentence, comes along as text, so a log can say what was wrong.
        const refuse = ( reason, cause ) => settle( () => reject( new UploadRefusedError( reason, cause ? { cause: new Error( cause ) } : undefined ) ) );
        // xlsx.load cannot be interrupted from inside, so the only way to stop it is to stop its thread.
        const timer = setTimeout( () => refuse( REFUSAL.TIME ), limits.timeoutMs );
        worker.on( "message", ( message ) => {
            if ( message.refused ) {
                refuse( message.refused, message.cause );
            } else if ( message.failed ) {
                const error = new Error( message.failed.message );
                error.name = message.failed.name || "Error";
                error.stack = message.failed.stack || error.stack;
                settle( () => reject( error ) );
            } else {
                settle( () => resolve( message.result ) );
            }
        } );
        worker.on( "error", ( error ) => {
            // Node stops a worker whose heap passed maxOldGenerationSizeMb with this code; nothing else maps to "memory".
            if ( error && error.code === "ERR_WORKER_OUT_OF_MEMORY" ) {
                refuse( REFUSAL.MEMORY );
            } else {
                settle( () => reject( error ) );
            }
        } );
        worker.on( "messageerror", ( error ) => settle( () => reject( error ) ) );
        worker.on( "exit", ( code ) => settle( () => reject( new Error( `The upload reader stopped with exit code ${ code } and no answer.` ) ) ) );
    } );
};
