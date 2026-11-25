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
 * Uploading a workbook or a code list into a spec's development version (plan 9b, Task 6; staff spec §6.3): checked
 * first, writing nothing, then loaded on the editor's word. The file arrives as its raw bytes on the portal's own route,
 * `POST /app/upload/:spec?step=check|load`: the framework reads every service's body as JSON under a fixed 1 MiB limit
 * (web-server.js:648-652) and has no file upload, and CL011's CSV alone is 24 MB. An `application/octet-stream` body is
 * left unread by the framework's parsers and reaches the route past the session, the origin and CSRF checks, the
 * protection and the role refresh (measured, Step 1), so the route reads it itself, under the byte limit. The importer
 * then reads it in its worker under the other limits, and the data layer checks or loads it. The browser keeps the file
 * between the two steps, so the server holds nothing between them.
 */

const { createHash } = require( "node:crypto" );
const exceptions = require( "@ti-engine/core/exceptions" );
const { UploadSpecError, checkUpload, listDevelopment, loadUpload } = require( "@health-dev-portal/data/development" );
const { listSpecKinds } = require( "@health-dev-portal/data/versions" );
const { DEFAULT_LIMITS, readUpload } = require( "@health-dev-portal/importer/upload" );
const { SPEC_KIND } = require( "@health-dev-portal/spec-model/kinds" );
const { specName } = require( "#spec-names" );
const context = require( "#studio/context" );
const { refuse, refusalOf } = require( "#studio/refusals" );
const { editorSpecsOf, requireEditor, requireSpecOf } = require( "#studio/roles" );

/**
 * The two steps of an upload: `check` reads the file and says what it would change, writing nothing; `load` writes it.
 *
 * @type {ReadonlyArray<string>}
 * @public
 */
module.exports.UPLOAD_STEPS = Object.freeze( [ "check", "load" ] );

// The longest name a file system gives a file, in characters (NTFS, ext4 in bytes): a longer one is no file's name.
const LONGEST_NAME = 255;
// What a file's own name never holds: a control character, or a separator that would make it a path.
const notInAName = ( letter ) => letter.codePointAt( 0 ) < 0x20 || letter.codePointAt( 0 ) === 0x7F || letter === "/" || letter === "\\";
// The longest delay setTimeout keeps; readUpload refuses a longer one, and here it is refused at start instead.
const LONGEST_TIMEOUT = 2147483647;

// The importer's limits, and how many uploads the portal reads at once (plan 9b, Task 6, fix round 1). Each upload holds
// its file, up to `maxBytes`, and reads it in a worker of up to `maxMemoryMb`: about half a gigabyte for CL011, in the
// process that serves the public site. Two leave room for one editor's check while another's load runs.
const DEFAULTS = Object.freeze( { ...DEFAULT_LIMITS, concurrent: 2 } );

/**
 * The limits uploads are read under: the importer's measured `DEFAULT_LIMITS`, and `concurrent`, how many uploads are
 * read, checked or loaded at once, 2 by default; each one the service configuration's `upload` names replaced. Checked
 * once, as the portal starts, so a mistyped limit stops the start rather than failing every upload with a 500 when the
 * importer refuses it.
 *
 * @method
 * @param {Object} [configured] The service configuration's `upload`, if any.
 * @returns {Readonly<import( "@health-dev-portal/importer/upload" ).UploadLimits & {concurrent: number}>}
 * @throws {TypeError} For a configuration that is no object, or a name that is not a limit, either of which would otherwise leave the
 *     defaults in force unnoticed; for a value that is not a positive number, or for `concurrent` a positive whole number; or a time
 *     longer than setTimeout keeps.
 * @public
 */
module.exports.uploadLimits = ( configured = {} ) => {
    const given = configured === null || configured === undefined ? {} : configured;
    // A block that is no object names nothing: `false`, a number or a list passed the name check unread, and the defaults held while the
    // operator believed their own in force (CodeRabbit on PR 11).
    if ( typeof given !== "object" || Array.isArray( given ) ) {
        throw new TypeError( `The upload configuration is an object of limits, not ${ JSON.stringify( given ) }.` );
    }
    for ( const name of Object.keys( given ) ) {
        if ( !Object.hasOwn( DEFAULTS, name ) ) {
            throw new TypeError( `"${ name }" is not an upload limit: ${ Object.keys( DEFAULTS ).join( ", " ) } are.` );
        }
    }
    const limits = { ...DEFAULTS, ...given };
    for ( const [ name, value ] of Object.entries( limits ) ) {
        if ( typeof value !== "number" || !Number.isFinite( value ) || value <= 0 ) {
            throw new TypeError( `The upload limit ${ name } must be a positive number, not ${ JSON.stringify( value ) }.` );
        }
    }
    if ( !Number.isInteger( limits.concurrent ) ) {
        throw new TypeError( `The upload limit concurrent must be a whole number, not ${ limits.concurrent }.` );
    }
    if ( limits.timeoutMs > LONGEST_TIMEOUT ) {
        throw new TypeError( `The upload limit timeoutMs must be at most ${ LONGEST_TIMEOUT } ms.` );
    }
    return Object.freeze( limits );
};

// The importer's own limits, without the portal's: what `readUpload` is given.
const readingLimits = ( limits ) => Object.fromEntries( Object.keys( DEFAULT_LIMITS ).map( ( name ) => [ name, limits[ name ] ] ) );

// The step, as the query gives it: a string, one of the two. Repeated (`?step=check&step=load`) it is an array, and refused.
const stepOf = ( query ) => {
    const step = query ? query.step : undefined;
    if ( typeof step !== "string" || !module.exports.UPLOAD_STEPS.includes( step ) ) {
        throw refuse( "studio.refused.upload.step" );
    }
    return step;
};

// The file's name, which the screen sends percent-encoded: `fetch` refuses a header value outside ISO-8859-1, and a
// Bulgarian name is Cyrillic (measured in Node and in Chromium). A malformed escape is refused, not a 500: decoding
// throws a URIError.
const nameOf = ( request ) => {
    let name;
    try {
        name = decodeURIComponent( request.get( "x-upload-name" ) || "" );
    } catch {
        throw refuse( "studio.refused.upload.name" );
    }
    const letters = [ ...name ];
    if ( name.trim() === "" || letters.length > LONGEST_NAME || letters.some( notInAName ) ) {
        throw refuse( "studio.refused.upload.name" );
    }
    return name;
};

// The spec's kind, which says how the importer reads the file. Neither an unknown spec nor the nomenclatures is read at
// all: the whole nomenclatures workbook is a migration input only, and the importer would refuse its kind as a fault.
const kindOf = async ( db, spec ) => {
    const found = ( await listSpecKinds( db ) ).find( ( one ) => one.id === spec );
    if ( !found ) {
        throw new UploadSpecError( "unknown", spec );
    }
    if ( found.kind === SPEC_KIND.NOMENCLATURES ) {
        throw new UploadSpecError( "nomenclatures", spec );
    }
    return found.kind;
};

const tooLarge = () => refuse( "studio.refused.upload.size", exceptions.httpCode.C_413 );

// Refuses a request, its body unread, and drops the body as it comes: flowing with no listener, the stream discards it,
// so a client still sending is answered rather than reset (measured in Step 1). Node would drop an unread body itself once
// the answer is sent; resumed here, it starts at once.
const refuseUnread = ( request, refusal ) => {
    request.resume();
    return refusal;
};

/**
 * Reads a request's body, at most `maxBytes` of it; a body whose `Content-Length` says it is longer is refused before
 * this, by `upload`. A streamed one, which says no length, is counted as it arrives and refused once past the limit (Node
 * frames a body by its stated length, so no other body can pass it). Past the limit nothing more is kept, but the rest is
 * still read and dropped, so that a client still sending is answered the 413. Measured in Step 1: with the connection
 * closed or the socket destroyed, fetch, node:http and Chromium were reset instead for any body over a few hundred
 * kilobytes, and with a stream that had been read and was then paused, Chromium, which sends the whole body before it
 * reads an answer, waited for the server's request timeout (180 s). The drain is bounded by that timeout, as it is for
 * every request the framework refuses before reading its body. The chunks are let go once joined.
 *
 * @method
 * @param {Object} request The Express request, its body unread.
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 * @throws {TiException} 413 `studio.refused.upload.size`; 400 when the client goes away before the body is whole.
 * @public
 */
module.exports.readBody = ( request, maxBytes ) => new Promise( ( resolve, reject ) => {
    // The client went away before the file was whole: no fault of the server's, so a 400 nobody receives, which the
    // framework logs as one. Passed on as it was, the stream's error was a 500, logged as an error with its stack for every
    // upload abandoned halfway.
    const gone = () => exceptions.raise( exceptions.exceptionCode.E_WEB_INVALID_REQUEST_BODY, null, exceptions.httpCode.C_400 );
    // Gone already, while the route was still looking up the spec: an aborted stream emits nothing to a listener attached
    // after it was aborted, neither `error` nor `end` (measured on Node 26.3.1), so the upload waited for its file for good
    // and kept its place at the gate.
    if ( request.destroyed || request.readableAborted ) {
        reject( gone() );
        return;
    }
    const chunks = [];
    let length = 0;
    // Every listener this attaches is taken off again as it settles, whatever the outcome. The request lives on through the
    // check or the load, and a listener left on it kept its closure, `resolve` with it, and through `resolve` the settled
    // promise and its body: a 32 MiB body was still reachable after gc while a load ran (review of fix round 1, measured).
    const listeners = {
        data: ( chunk ) => {
            length += chunk.length;
            if ( length > maxBytes ) {
                // Still flowing with no listener, the stream drops the rest as it comes. Not paused: a stream once read is not
                // drained by Node when the answer is sent, so a paused one would hold the client until the request timeout.
                settle( () => reject( tooLarge() ) );
                return;
            }
            chunks.push( chunk );
        },
        end: () => {
            const body = Buffer.concat( chunks, length );
            settle( () => resolve( body ) );
        },
        error: () => settle( () => reject( gone() ) ),
        // A stream closed before it was complete is gone too, whether or not it said so by an error: settled either way, the
        // upload gives its place back.
        close: () => {
            if ( !request.complete ) {
                settle( () => reject( gone() ) );
            }
        }
    };
    const settle = ( outcome ) => {
        for ( const [ event, listener ] of Object.entries( listeners ) ) {
            request.off( event, listener );
        }
        chunks.length = 0;
        outcome();
    };
    for ( const [ event, listener ] of Object.entries( listeners ) ) {
        request.on( event, listener );
    }
} );

// The anomalies as the data layer gives them, each with no more than the screen shows.
const anomaliesOf = ( anomalies ) => anomalies.map( ( anomaly ) => ( { type: anomaly.type, level: anomaly.level, message: anomaly.message, sheet: anomaly.sheet,
    row: anomaly.row, column: anomaly.column } ) );

// Reads the body and hands it to the importer, which copies it for its worker before it returns. The bytes live only in
// this call, so they are let go once the importer has them rather than held through a check or a load: one copy of a
// 35 MiB file less for every upload under way. The file's record is taken from them first, for a load.
const startReading = async ( request, limits, { spec, step, name, kind } ) => {
    const bytes = await module.exports.readBody( request, limits.maxBytes );
    const file = step === "load" ? { name: name, size: bytes.length, sha256: createHash( "sha256" ).update( bytes ).digest( "hex" ) } : null;
    // No blueprint catalogue: the data layer's content check binds a module's groups to it (checkUpload, loadTargets), so a
    // read that bound them as well would only report the same anomalies twice, and read the catalogue on every upload.
    return { file: file, reading: readUpload( bytes, { spec: spec, kind: kind, fileName: name, limits: readingLimits( limits ) } ) };
};

// Reads the file, then checks or loads it: what an upload does once the gate has let it in.
const readAndApply = async ( request, limits, upload ) => {
    const db = context.instance.db;
    const store = context.instance.store;
    const { spec, step } = upload;
    const { file, reading } = await startReading( request, limits, upload );
    const read = await reading;
    if ( read.readBlocking ) {
        // The data layer refuses it too; refused here, the answer carries the anomalies that say why, which the screen
        // lists, since the file can be mended only by someone who knows what to mend (record §5.3).
        throw refuse( "studio.refused.upload.blocked", exceptions.httpCode.C_422, { anomalies: anomaliesOf( read.anomalies ) } );
    }
    if ( step === "check" ) {
        const checked = await checkUpload( db, store, spec, read );
        return { step: step, spec: spec, changes: checked.changes, anomalies: anomaliesOf( checked.anomalies ), written: false };
    }
    const loaded = await loadUpload( db, store, spec, read, { actor: request.session.studio.key, now: new Date(), file: file } );
    // No count of the changes: the check before it showed them, and counting again compares the whole list once more
    // (0.6-1.1 s for CL011 in Task 4) on top of the load itself.
    return { step: step, spec: spec, changes: null, anomalies: anomaliesOf( loaded.anomalies ), written: true };
};

// One upload, from the spec to the answer's data. The order is the cheapest refusal first, and the file is read last of
// all, so a request refused for who sends it, its step, its name, its type, its spec, its stated length or a full gate is
// never read. The gate admits `limits.concurrent` uploads at once and refuses the next at once: queued, each would hold its body
// in memory while it waited, which is what the gate is there to prevent. Its place is given back however the upload ends.
const upload = async ( request, limits, gate ) => {
    const session = request.session;
    const spec = request.params.spec;
    requireSpecOf( session, spec );
    const step = stepOf( request.query );
    const name = nameOf( request );
    // A body of another type was read by the framework's own parser before any route, as JSON or as a form (measured), so
    // the stream holds nothing left to read. Read from the header, not by `request.is`, which says nothing of an empty body:
    // an empty file is refused by the importer for what it is, not for how it was sent.
    if ( String( request.get( "content-type" ) || "" ).split( ";" )[ 0 ].trim().toLowerCase() !== "application/octet-stream" ) {
        throw refuse( "studio.refused.upload.type", exceptions.httpCode.C_415 );
    }
    // The spec before the length, so that the nomenclatures or a spec that is none is refused for what it is, whatever its size.
    const kind = await kindOf( context.instance.db, spec );
    const declared = Number( request.get( "content-length" ) );
    if ( Number.isFinite( declared ) && declared > limits.maxBytes ) {
        throw refuseUnread( request, tooLarge() );
    }
    // Checked and taken in one turn of the event loop, after the last await, so two requests cannot both take the last place.
    if ( gate.running >= limits.concurrent ) {
        throw refuseUnread( request, refuse( "studio.refused.upload.busy", exceptions.httpCode.C_503 ) );
    }
    gate.running += 1;
    try {
        return await readAndApply( request, limits, { spec: spec, step: step, name: name, kind: kind } );
    } finally {
        gate.running -= 1;
    }
};

/**
 * The upload route's handler, for `POST /app/upload/:spec?step=check|load`. The body is the file's bytes, sent as
 * `application/octet-stream`, `X-Upload-Name` its name, percent-encoded, whose extension says CSV or workbook, and
 * `x-xsrf-token` the session's token. It answers `{ isSuccessful, data: { step, spec, changes, anomalies, written } }`:
 * `changes` the check's count of items added, changed and removed (`null` for a load), `anomalies` the check's, or the
 * development version's after a load. Every answer is `no-store`, a refusal included: it is set first, and the
 * framework's error handler keeps it (measured).
 *
 * Only `limits.concurrent` uploads are read, checked or loaded at once, counted by the handler: one handler per server.
 *
 * @method
 * @param {Readonly<import( "@health-dev-portal/importer/upload" ).UploadLimits & {concurrent: number}>} limits As
 *     `uploadLimits` gives them.
 * @returns {function( Object, Object, function ): void} An Express handler. A refusal goes to the framework's error handler
 *     (`next`), so the shell shows it as it shows any other: 403 for anyone not an editor of the spec, 413 for a file over
 *     the size limit, 415 for a body that is not raw bytes, 503 `studio.refused.upload.busy` while as many uploads as
 *     `concurrent` are under way, and 422, its `details` a `studio.refused.*` label, for the rest.
 * @public
 */
module.exports.uploadHandler = ( limits ) => {
    const gate = { running: 0 };
    return ( request, response, next ) => {
        response.set( "Cache-Control", "no-store" );
        upload( request, limits, gate ).then( ( data ) => {
            response.status( exceptions.httpCode.C_200 ).json( { isSuccessful: true, data: data } );
        } ).catch( ( error ) => next( exceptions.raise( refusalOf( error ) ) ) );
    };
};

// The state of a spec's development version, as the screen names it: none yet, open, or in a release by its status.
const stateOf = ( development ) => {
    if ( !development ) {
        return "none";
    }
    return development.release ? development.release.status : "development";
};

/**
 * The Upload screen's data: the specs this editor may upload into, each with its kind, its name in the screen's
 * language, and its development version's state, and the limits, so the screen can say them and refuse a file over the
 * size limit before sending it. The nomenclatures are never offered. A limited editor is offered their own specs alone,
 * read through `editorSpecsOf`, which never hands out a limit without the role.
 *
 * @method
 * @param {Object} db
 * @param {Object} session
 * @param {string} [language] The screen's language.
 * @param {Readonly<import( "@health-dev-portal/importer/upload" ).UploadLimits>} limits
 * @returns {Promise<{specs: Array<{id: string, kind: string, name: string, state: string}>, limits: Object}>} The specs in
 *     the order of their IDs. `state` is `none`, `development`, or the status of the release the version is in (`review`,
 *     `returned`).
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session is an editor's.
 * @public
 */
module.exports.uploadSpecsView = async ( db, session, language, limits ) => {
    requireEditor( session );
    const own = editorSpecsOf( session );
    const [ kinds, developing ] = await Promise.all( [ listSpecKinds( db ), listDevelopment( db ) ] );
    const development = new Map( developing.map( ( one ) => [ one.spec, one ] ) );
    const specs = kinds.filter( ( one ) => one.kind !== SPEC_KIND.NOMENCLATURES && ( own === null || own.includes( one.id ) ) )
        .map( ( one ) => ( { id: one.id, kind: one.kind, name: specName( one.id, language === "en" ? "en" : "bg" ), state: stateOf( development.get( one.id ) ) } ) );
    return { specs: specs, limits: { ...limits } };
};
