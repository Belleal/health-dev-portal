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
 * The upload route and the Upload screen (plan 9b, Task 6), against a real server on a copy of the seed, started with
 * small upload limits: a file's raw bytes reach `POST /app/upload/:spec` past the framework's sign-in, CSRF and role
 * refresh; a check writes nothing and a load writes and records the file; every refusal names its reason as a label and
 * leaves the data as it was. Then the screen, in Chromium: Load waits for a check of that very file for that spec, a
 * file over the limit is refused without a request, and a check or a load is sent once and shown as working. The files
 * are the seed's own published lists, written in the download layout, or built here byte by byte.
 */

/* global document -- the functions handed to `waitForFunction` run in the browser. */

const { after, before, describe, it, mock } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { createHash } = require( "node:crypto" );
const diagnostics = require( "node:diagnostics_channel" );
const fs = require( "node:fs" );
const http = require( "node:http" );
const path = require( "node:path" );
// First: it sets the environment ti-engine reads as it loads.
const { IN_CI, SEED, SEEDED, seedContent, startPortal } = require( "./support/server" );
const { workbookPart, zipOf } = require( "./support/archives" );
const { grant, signIn } = require( "./support/staff" );
const logger = require( "@ti-engine/core/logger" );
const { openDatabase } = require( "@health-dev-portal/data/database" );
const { lastUpload } = require( "@health-dev-portal/data/development" );
const { submitRelease } = require( "@health-dev-portal/data/releases" );
const { EVERY_SPEC, ROLE } = require( "@health-dev-portal/data/staff" );
const { findVersion, listSpecKinds } = require( "@health-dev-portal/data/versions" );
const { MAX_KEY_BYTES } = require( "@health-dev-portal/importer/upload" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const labels = require( "../studio/labels.json" ).studio;

// Small enough that a test file passes them cheaply, large enough for the seed's lists: CL009's CSV is about 1 KB.
const LIMITS = Object.freeze( { maxBytes: 256 * 1024, maxInflatedBytes: 1024 * 1024, timeoutMs: 30000, maxMemoryMb: 256, concurrent: 2 } );
// The public e-Prescription workbook the seed was built from (npm run fixtures:fetch): 179 KB, 898 KB once inflated, 28 sheets.
const MODULE_WORKBOOK = path.resolve( __dirname, "../../../.fixtures/public/eprescription-1.5.1.xlsx" );
// The framework reads every JSON body under this limit before any route runs (web-server.js:651).
const JSON_LIMIT = 1024 * 1024;
const MiB = 1024 * 1024;

// A list as the seed published it, with one description changed and one entry added: what an editor would upload. The
// new key is a whole number, as the two lists' keys are, so the list's key type stays as it is.
const changedList = async ( spec ) => {
    const content = structuredClone( await seedContent( spec, SEED.nomenclatures ) );
    const entries = content.list.entries;
    entries[ entries.length - 1 ].description.bg = "Синтетично променено описание за тестовете";
    entries.push( { ...structuredClone( entries[ entries.length - 1 ] ), key: "9999", description: { bg: "Синтетичен запис за тестовете", en: "A synthetic entry for the tests" } } );
    return content;
};

// Windows-1251 puts А…я at 0xC0…0xFF; a byte the code page has no letter for here is written as "?", and the UTF-8 byte
// order mark is dropped, as a code page has none. No UTF-8 sequence starts with a run of those bytes, so the file cannot be
// read as UTF-8.
const cp1251 = ( text ) => Buffer.from( Array.from( text.charCodeAt( 0 ) === 0xFEFF ? text.slice( 1 ) : text, ( letter ) => {
    const code = letter.codePointAt( 0 );
    if ( code < 0x80 ) {
        return code;
    }
    return code >= 0x410 && code <= 0x44F ? 0xC0 + code - 0x410 : 0x3F;
} ) );

describe( "The upload route", { skip: !SEEDED && "build the seed first: npm run fixtures:fetch, then npm test --workspace packages/portal" }, () => {

    let portal;
    let csv;
    const sessions = new Map();
    before( async () => {
        portal = await startPortal( { serviceConfig: { upload: LIMITS } } );
        for ( const username of [ "editor", "editor-cl009", "reader", "nobody", "admin" ] ) {
            await signIn( portal.url, username );
        }
        await grant( portal.database, "editor", [ { role: ROLE.EDITOR, spec: EVERY_SPEC } ] );
        await grant( portal.database, "editor-cl009", [ { role: ROLE.EDITOR, spec: "CL009" } ] );
        await grant( portal.database, "reader", [ { role: ROLE.READER, spec: EVERY_SPEC } ] );
        await grant( portal.database, "admin", [ { role: ROLE.ADMIN, spec: EVERY_SPEC } ] );
        for ( const username of [ "editor", "editor-cl009", "reader", "nobody", "admin" ] ) {
            sessions.set( username, await signIn( portal.url, username ) );
        }
        csv = Buffer.from( codeListCsv( await changedList( "CL009" ) ) );
    } );
    after( async () => {
        if ( portal ) {
            await portal.stop();
        }
    } );

    const withDatabase = async ( work ) => {
        const db = await openDatabase( `sqlite:${ portal.database }` );
        try {
            return await work( db );
        } finally {
            await db.close();
        }
    };
    // Everything an upload could write: each version's stage and content, every edit and every changelog entry, and what the development
    // versions, the only ones an upload writes into, hold of anomalies and changelog. Counts alone let a refused upload that rewrote an anomaly
    // or an entry in place pass as having written nothing (CodeRabbit on PR 11).
    const snapshot = () => withDatabase( async ( db ) => JSON.stringify( [
        await db.all( "SELECT id, spec_id, stage, content_hash, release_id FROM versions ORDER BY id" ),
        await db.all( "SELECT version_id, edit_no FROM edit_log ORDER BY version_id, edit_no" ),
        ( await db.get( "SELECT COUNT( * ) AS n FROM changelog_entries" ) ).n,
        ( await db.get( "SELECT COUNT( * ) AS n FROM releases" ) ).n,
        await db.all( `SELECT a.version_id, a.anomaly_no, a.item_no, a.type, a.level, a.message, a.details FROM anomalies a JOIN versions v ON v.id = a.version_id
            WHERE v.stage = 'development' ORDER BY a.version_id, a.anomaly_no` ),
        await db.all( `SELECT e.id, e.revision, e.position_no, e.difference_key, e.category, e.text_bg, e.text_en, e.dropped, e.flagged FROM changelog_entries e
            JOIN versions v ON v.id = e.version_id WHERE v.stage = 'development' ORDER BY e.id` )
    ] ) );

    // A file sent as the Upload screen sends it: its bytes, its name percent-encoded, the session's token in the header.
    const upload = ( spec, step, session, body, { name = "CL009.csv", headers = {} } = {} ) => fetch( `${ portal.url }/app/upload/${ spec }?step=${ step }`, {
        method: "POST", redirect: "manual",
        headers: { accept: "application/json", "content-type": "application/octet-stream", "x-upload-name": encodeURIComponent( name ),
            ...( session === null ? {} : { cookie: session.cookie, "x-xsrf-token": session.token, origin: portal.url } ), ...headers },
        body: body, ...( body instanceof ReadableStream ? { duplex: "half" } : {} ) } );
    // A refusal the framework makes before the route, by its status and its exception's code (`null` for no body). Its
    // caching is the framework's own, as for any other address, so it is not asserted here.
    const assertFramework = async ( response, status, code, message ) => {
        assert.equal( response.status, status, message );
        const text = await response.text();
        assert.equal( text === "" ? null : JSON.parse( text ).exception.code, code, message );
    };
    // A refusal by the route, through the framework's error handler: its status, `no-store`, and the reason as a label key
    // the screen shows.
    const assertRefused = async ( response, status, details, message ) => {
        assert.equal( response.status, status, message );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        const body = await response.json();
        assert.equal( body.isSuccessful, false, message );
        if ( details !== undefined ) {
            assert.equal( body.exception.data && body.exception.data.details, details, message );
        }
        return body;
    };
    const dataOf = async ( response, message ) => {
        assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        assert.match( response.headers.get( "content-type" ), /^application\/json/, message );
        const body = await response.json();
        assert.equal( body.isSuccessful, true, message );
        return body.data;
    };
    const view = ( name, session ) => fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: { accept: "application/json", cookie: session.cookie } } );

    // Measured in Step 1 (web-framework 1.63.1): an `application/octet-stream` body is left unread by the JSON and
    // urlencoded parsers, which read their own types before any route, so the route reads the bytes itself; and the request
    // has passed the session, the origin check, the CSRF check (by header), the protection and the role refresh by then.
    it( "the raw body reaches the route behind the framework's sign-in, CSRF and role refresh", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        // Read whole: the route reads it and answers its check.
        assert.equal( ( await dataOf( await upload( "CL009", "check", editor, csv ), "an editor's file" ) ).spec, "CL009" );
        // Over the JSON parser's limit, the route itself answers, with its own reason: the parser never touched it. Sent as
        // JSON, the same bytes are refused by the parser before any route, with the framework's own code and no reason.
        const large = Buffer.alloc( 2 * JSON_LIMIT, 0x61 );
        await assertRefused( await upload( "CL009", "check", editor, large ), 413, "studio.refused.upload.size", "2 MiB of raw bytes" );
        await assertFramework( await upload( "CL009", "check", editor, large, { headers: { "content-type": "application/json" } } ), 413, 4008, "2 MiB of JSON" );
        // A body of another type is read by the framework's parser before the route, so the route refuses it rather than
        // read a stream that is already spent.
        await assertRefused( await upload( "CL009", "check", editor, "{}", { headers: { "content-type": "application/json" } } ), 415, "studio.refused.upload.type", "JSON" );

        // Refused as the framework refuses, before the route: no token is the CSRF check's 403, before the protection; a
        // token with no session is the protection's 401, with no body; the wrong origin is the origin check's 403.
        await assertFramework( await upload( "CL009", "check", null, csv ), 403, 4004, "anonymous" );
        const first = await fetch( `${ portal.url }/csrf-token`, { redirect: "manual" } );
        const cookie = first.headers.getSetCookie().map( ( line ) => line.split( ";" )[ 0 ] ).join( "; " );
        const token = decodeURIComponent( /ti-xsrf-token=([^;]+)/.exec( cookie )[ 1 ] );
        await assertFramework( await upload( "CL009", "check", { cookie: cookie, token: token }, csv ), 401, null, "a token, no session" );
        await assertFramework( await upload( "CL009", "check", { ...editor, token: "" }, csv ), 403, 4004, "no token" );
        await assertFramework( await upload( "CL009", "check", editor, csv, { headers: { origin: "https://elsewhere.example.test" } } ), 403, 4005, "another origin" );
        // Signed in without the editor role: refused by the route, whatever else they hold.
        for ( const username of [ "nobody", "reader", "admin" ] ) {
            const refused = await assertRefused( await upload( "CL009", "check", sessions.get( username ), csv ), 403, undefined, username );
            assert.equal( refused.exception.code, 2002, username );
        }
        // The role taken away mid-session holds from the next request: the refresh runs before the route.
        await grant( portal.database, "editor", [] );
        await assertRefused( await upload( "CL009", "check", editor, csv ), 403, undefined, "the role taken away" );
        await grant( portal.database, "editor", [ { role: ROLE.EDITOR, spec: EVERY_SPEC } ] );
        assert.equal( ( await upload( "CL009", "check", editor, csv ) ).status, 200, "the role given back" );
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    it( "check reads and reports and writes nothing", async () => {
        const before = await snapshot();
        const data = await dataOf( await upload( "CL009", "check", sessions.get( "editor" ), csv ), "check" );
        assert.deepEqual( [ data.step, data.spec, data.written ], [ "check", "CL009", false ] );
        // One description changed and one entry added, against what a development version would start from.
        assert.deepEqual( data.changes, { added: 1, changed: 1, removed: 0 } );
        assert.ok( Array.isArray( data.anomalies ) );
        assert.equal( await snapshot(), before, "nothing changed" );
        assert.equal( await withDatabase( ( db ) => findVersion( db, "CL009", { stage: "development" } ) ), null, "no development version was started" );
    } );

    it( "refuses a file over the size limit with 413 and writes nothing", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        // Declared by its length: refused before a byte of it is read.
        await assertRefused( await upload( "CL009", "check", editor, Buffer.alloc( LIMITS.maxBytes + 1, 0x61 ) ), 413, "studio.refused.upload.size", "one byte over" );
        // With no length, streamed: counted as it arrives, and refused once past the limit. Measured in Step 1: the route keeps
        // reading what is still on its way and drops it, so the client is answered 413 and the connection stays; with the
        // socket destroyed or closed, fetch, node:http and Chromium were reset for any body over a few hundred KB, and with
        // the stream paused, Chromium waited for the server's request timeout.
        const chunk = Buffer.alloc( 64 * 1024, 0x61 );
        let sent = 0;
        const stream = new ReadableStream( {
            pull( controller ) {
                if ( sent >= 8 * MiB ) {
                    controller.close();
                    return;
                }
                sent += chunk.length;
                controller.enqueue( chunk );
            }
        } );
        await assertRefused( await upload( "CL009", "check", editor, stream ), 413, "studio.refused.upload.size", "streamed, 8 MiB" );
        // At the limit it is read, and refused for what it is, not for its size.
        const atLimit = await upload( "CL009", "check", editor, Buffer.alloc( LIMITS.maxBytes, 0x61 ) );
        assert.notEqual( atLimit.status, 413, "at the limit" );
        await atLimit.body.cancel();
        // The connection is still good for the next request.
        assert.equal( ( await upload( "CL009", "check", editor, csv ) ).status, 200, "after a refusal" );
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    it( "takes a client that goes away halfway through its file for no server error, and writes nothing", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        const log = mock.method( logger, "log" );
        try {
            const url = new URL( portal.url );
            await new Promise( ( resolve ) => {
                const request = http.request( { host: url.hostname, port: url.port, method: "POST", path: "/app/upload/CL009?step=load", headers: { accept: "application/json",
                    "content-type": "application/octet-stream", "content-length": 64 * 1024, "x-upload-name": "CL009.csv", cookie: editor.cookie, "x-xsrf-token": editor.token,
                    origin: portal.url } } );
                request.on( "error", () => resolve() );
                request.write( csv, () => setTimeout( () => {
                    request.destroy();
                    resolve();
                }, 200 ) );
            } );
            // Long enough for the server to see the socket close and answer it.
            await new Promise( ( resolve ) => setTimeout( resolve, 500 ) );
            const errors = log.mock.calls.filter( ( call ) => call.arguments[ 1 ] === logger.logSeverity.ERROR ).map( ( call ) => String( call.arguments[ 0 ] ) );
            assert.deepEqual( errors, [] );
        } finally {
            log.mock.restore();
        }
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    // Each upload holds its file in memory, up to `maxBytes`, and reads it in a worker of up to `maxMemoryMb`: about half a
    // gigabyte for CL011, in the process that serves the public site. So only `concurrent` run at once, and another is
    // refused at once rather than queued, since a queue would hold its body in memory too.
    it( "admits two uploads at once, refuses a third with 503 and writes nothing, and admits the next once they are done", async () => {
        const editor = sessions.get( "editor" );
        // Two uploads whose files are still arriving: each holds its place while the route waits for the rest. They are
        // known to have reached the server by the channel Node announces every request on, and given a moment more to
        // pass the framework's checks and reach the gate.
        const arrived = [];
        const onRequest = ( { request } ) => request.url.startsWith( "/app/upload/" ) && arrived.push( request.url );
        diagnostics.subscribe( "http.server.request.start", onRequest );
        // Each held upload notes when it is answered, so that whether it had been by a later moment is read from a flag. A
        // race against a settled promise cannot tell: the answer's own `then` settles a job later, so it lost even for an
        // upload answered long before (review of fix round 1, measured).
        const held = [ 0, 1 ].map( () => {
            let controller = null;
            let finished = false;
            const body = new ReadableStream( { start( opened ) {
                controller = opened;
                opened.enqueue( csv.subarray( 0, 64 ) );
            } } );
            const one = {
                answered: false,
                // Once only, so that the `finally` below may always call it.
                finish: () => {
                    if ( !finished ) {
                        finished = true;
                        controller.enqueue( csv.subarray( 64 ) );
                        controller.close();
                    }
                },
                response: upload( "CL009", "check", editor, body )
            };
            one.response.then( () => {
                one.answered = true;
            }, () => {
                one.answered = true;
            } );
            return one;
        } );
        try {
            try {
                for ( let wait = 0; arrived.length < held.length && wait < 100; wait++ ) {
                    await new Promise( ( resolve ) => setTimeout( resolve, 50 ) );
                }
                assert.equal( arrived.length, held.length, "both held uploads reached the server" );
                await new Promise( ( resolve ) => setTimeout( resolve, 500 ) );
            } finally {
                diagnostics.unsubscribe( "http.server.request.start", onRequest );
            }
            const before = await snapshot();
            // A check, not a load: were it let through after all, it would write nothing into the portal the other tests share.
            await assertRefused( await upload( "CL009", "check", editor, csv ), 503, "studio.refused.upload.busy", "a third, while two are read" );
            assert.equal( await snapshot(), before, "nothing changed" );
            assert.deepEqual( held.map( ( one ) => one.answered ), [ false, false ], "the held uploads are still being read" );
        } finally {
            // Whatever failed above, the held bodies are finished and their places given back. Left open, they held both places
            // until the request timeout, and every upload test after this one was refused 503.
            for ( const one of held ) {
                one.finish();
            }
        }
        for ( const one of held ) {
            assert.equal( ( await dataOf( await one.response, "a held upload, finished" ) ).step, "check" );
        }
        assert.equal( ( await dataOf( await upload( "CL009", "check", editor, csv ), "the next" ) ).step, "check" );
    } );

    // An aborted request emits nothing to listeners attached after it was aborted (measured on Node 26.3.1), so an upload
    // whose client went away while the route was still looking up its spec waited for its file for good, and kept its slot.
    it( "gives the slot back when a client goes away before its file is read", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        const url = new URL( portal.url );
        // More of them than there are slots: one that kept its slot would leave the upload after them refused.
        for ( let attempt = 0; attempt <= LIMITS.concurrent; attempt++ ) {
            await new Promise( ( resolve ) => {
                const request = http.request( { host: url.hostname, port: url.port, method: "POST", path: "/app/upload/CL009?step=check", headers: { accept: "application/json",
                    "content-type": "application/octet-stream", "content-length": 64 * 1024, "x-upload-name": "CL009.csv", cookie: editor.cookie, "x-xsrf-token": editor.token,
                    origin: portal.url } } );
                request.on( "error", () => resolve() );
                request.on( "close", () => resolve() );
                request.write( csv.subarray( 0, 64 ), () => request.destroy() );
            } );
        }
        await new Promise( ( resolve ) => setTimeout( resolve, 500 ) );
        assert.equal( ( await dataOf( await upload( "CL009", "check", editor, csv ), "after the aborted ones" ) ).step, "check" );
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    it( "refuses an inflation bomb, a file of the wrong kind, a Windows-1251 CSV and a sheet of another list, each with its label", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        // A few kilobytes that inflate to twice the limit: refused while it inflates, before any reader parses it.
        const bomb = zipOf( { "xl/workbook.xml": workbookPart( [ "CL009" ] ), "xl/worksheets/sheet1.xml": `<worksheet>${ " ".repeat( 2 * LIMITS.maxInflatedBytes ) }</worksheet>` } );
        assert.ok( bomb.length < 16 * 1024, `the bomb is small on the wire: ${ bomb.length } B` );
        const refusals = [
            [ "an inflation bomb", "CL009", bomb, "CL009.xlsx", "studio.refused.upload.inflated" ],
            [ "a CSV named as a workbook", "CL009", csv, "CL009.xlsx", "studio.refused.upload.format" ],
            [ "a list's CSV for a module", SEED.ePrescription.spec, csv, "CL009.csv", "studio.refused.upload.spec" ],
            [ "a CSV in Windows-1251", "CL009", cp1251( csv.toString( "utf8" ) ), "CL009.csv", "studio.refused.upload.encoding" ],
            [ "a sheet of another list", "CL009", zipOf( { "xl/workbook.xml": workbookPart( [ "CL008" ] ) } ), "CL009.xlsx", "studio.refused.upload.spec" ],
            // A workbook of another kind than the spec's (Review Focus 1). A module's workbook is many sheets, which a code
            // list's never is, so the importer refuses it by its count before it looks at their names; a list's one sheet
            // is read as a code list's, which a module is not.
            [ "the e-Prescription workbook for a code list", "CL009", fs.readFileSync( MODULE_WORKBOOK ), "eprescription-1.5.1.xlsx", "studio.refused.upload.sheets" ],
            [ "a code list's one-sheet workbook for a module", SEED.ePrescription.spec, zipOf( { "xl/workbook.xml": workbookPart( [ "CL009" ] ) } ), "CL009.xlsx",
                "studio.refused.upload.spec" ]
        ];
        for ( const [ what, spec, body, name, details ] of refusals ) {
            for ( const step of [ "check", "load" ] ) {
                await assertRefused( await upload( spec, step, editor, body, { name: name } ), 422, details, `${ what }, ${ step }` );
            }
        }
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    // PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021), and its indexes refuse a row over 2,704 bytes (SQLSTATE 54000): a file that
    // carried either checked clean and was a 500 at Load on PostgreSQL alone (plan 9b's final review, I3). Both are refused by the reader,
    // at either step, before anything is written; the portal's tests run on SQLite, which would have taken them.
    it( "refuses a file whose text holds U+0000, or whose key is longer than the bound, as format at both steps, and writes nothing", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        const withKey = async ( key ) => {
            const content = await changedList( "CL009" );
            content.list.entries[ content.list.entries.length - 1 ].key = key;
            return Buffer.from( codeListCsv( content ) );
        };
        const withDescription = async ( text ) => {
            const content = await changedList( "CL009" );
            content.list.entries[ 0 ].description.bg = text;
            return Buffer.from( codeListCsv( content ) );
        };
        const refusals = [
            [ "a NUL in a key", await withKey( "98\u000099" ) ],
            [ "a NUL in a description", await withDescription( "Синтетично\u0000описание" ) ],
            [ "a key longer than the bound", await withKey( "9".repeat( MAX_KEY_BYTES ) ) ]
        ];
        for ( const [ what, body ] of refusals ) {
            for ( const step of [ "check", "load" ] ) {
                await assertRefused( await upload( "CL009", step, editor, body ), 422, "studio.refused.upload.format", `${ what }, ${ step }` );
            }
        }
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    it( "refuses a file that cannot be read whole, with the anomalies that say why", async () => {
        const before = await snapshot();
        // A key twice: the reader drops the second row, so storing the list would hide the defect with it.
        const content = await changedList( "CL009" );
        content.list.entries.push( structuredClone( content.list.entries[ content.list.entries.length - 1 ] ) );
        const body = await assertRefused( await upload( "CL009", "check", sessions.get( "editor" ), Buffer.from( codeListCsv( content ) ) ), 422, "studio.refused.upload.blocked", "a key twice" );
        assert.ok( body.exception.data.anomalies.some( ( anomaly ) => anomaly.type === "duplicate-key" && anomaly.level === "blocking" ), JSON.stringify( body.exception.data.anomalies ) );
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    it( "refuses a name that is missing, malformed or too long, and a step that is neither, before reading the file", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        // Each sent with a body over the limit: a refusal for the name, and not for the size, shows nothing was read.
        const large = Buffer.alloc( LIMITS.maxBytes + 1, 0x61 );
        const names = { "a malformed escape": "%E0%A4%A.csv", "an empty name": "", "a name of 256 characters": encodeURIComponent( `${ "я".repeat( 252 ) }.csv` ),
            "a control character": encodeURIComponent( "CL009\n.csv" ), "a path": encodeURIComponent( "../CL009.csv" ) };
        for ( const [ what, sent ] of Object.entries( names ) ) {
            await assertRefused( await upload( "CL009", "check", editor, large, { headers: { "x-upload-name": sent } } ), 422, "studio.refused.upload.name", what );
        }
        const response = await fetch( `${ portal.url }/app/upload/CL009?step=check`, { method: "POST",
            headers: { accept: "application/json", "content-type": "application/octet-stream", cookie: editor.cookie, "x-xsrf-token": editor.token, origin: portal.url }, body: large } );
        await assertRefused( response, 422, "studio.refused.upload.name", "no name at all" );
        for ( const step of [ "save", "", "check&step=load" ] ) {
            await assertRefused( await upload( "CL009", step, editor, large ), 422, "studio.refused.upload.step", `step ${ JSON.stringify( step ) }` );
        }
        // 255 characters is a name.
        assert.equal( ( await upload( "CL009", "check", editor, csv, { name: `${ "я".repeat( 251 ) }.csv` } ) ).status, 200, "255 characters" );
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    // A Cyrillic name cannot be sent as it is: `fetch` refuses a header value outside ISO-8859-1, in Node and in Chromium
    // alike (measured), so the screen sends it percent-encoded and the route decodes it.
    it( "load writes and records the upload", async () => {
        const name = "Списък на лекарствата – CL009.csv";
        const data = await dataOf( await upload( "CL009", "load", sessions.get( "editor" ), csv, { name: name } ), "load" );
        assert.deepEqual( [ data.step, data.spec, data.written, data.changes ], [ "load", "CL009", true, null ] );
        assert.ok( Array.isArray( data.anomalies ) );
        const recorded = await withDatabase( async ( db ) => lastUpload( db, ( await findVersion( db, "CL009", { stage: "development" } ) ).id ) );
        assert.equal( recorded.actor, "local:editor" );
        assert.deepEqual( recorded.file, { name: name, size: csv.length, sha256: createHash( "sha256" ).update( csv ).digest( "hex" ) } );
        // What was loaded is what the file holds: checked again, it changes nothing.
        const again = await dataOf( await upload( "CL009", "check", sessions.get( "editor" ), csv ), "check after the load" );
        assert.deepEqual( again.changes, { added: 0, changed: 0, removed: 0 } );
    } );

    it( "a limited editor uploading into another's spec is refused", async () => {
        const before = await snapshot();
        const limited = sessions.get( "editor-cl009" );
        for ( const spec of [ "CL008", SEED.ePrescription.spec, "nomenclatures", "no-such-spec" ] ) {
            for ( const step of [ "check", "load" ] ) {
                const refused = await assertRefused( await upload( spec, step, limited, csv ), 403, undefined, `${ spec }, ${ step }` );
                assert.equal( refused.exception.code, 2002 );
            }
        }
        assert.equal( await snapshot(), before, "nothing changed" );
        assert.equal( ( await dataOf( await upload( "CL009", "check", limited, csv ), "their own spec" ) ).spec, "CL009" );
    } );

    it( "the nomenclatures spec is never offered or accepted", async () => {
        const before = await snapshot();
        const editor = sessions.get( "editor" );
        const offered = await dataOf( await view( "upload-specs", editor ), "upload-specs" );
        const ids = offered.specs.map( ( one ) => one.id );
        assert.equal( ids.includes( "nomenclatures" ), false );
        // Every other spec, in the order of their IDs.
        const others = ( await withDatabase( listSpecKinds ) ).filter( ( one ) => one.kind !== "nomenclatures" ).map( ( one ) => one.id );
        assert.deepEqual( ids, others );
        assert.ok( ids.includes( "CL009" ) && ids.includes( SEED.ePrescription.spec ) && ids.includes( "rules" ) );
        // Refused by name before a byte is read: the body is over the limit, and the answer is not a 413.
        for ( const step of [ "check", "load" ] ) {
            await assertRefused( await upload( "nomenclatures", step, editor, Buffer.alloc( LIMITS.maxBytes + 1, 0x61 ), { name: "nomenclatures.xlsx" } ), 422,
                "studio.refused.upload.nomenclatures", step );
        }
        await assertRefused( await upload( "no-such-spec", "check", editor, csv ), 422, "studio.refused.upload.unknown", "a spec that is none" );
        assert.equal( await snapshot(), before, "nothing changed" );
    } );

    it( "upload-specs names each spec's kind and development state, the limits, and only an editor's own specs", async () => {
        const editor = await dataOf( await view( "upload-specs", sessions.get( "editor" ) ), "editor" );
        const of = ( id ) => editor.specs.find( ( one ) => one.id === id );
        assert.deepEqual( of( "CL009" ), { id: "CL009", kind: "code-list", name: "CL009", state: "development" }, "loaded by the test before" );
        assert.deepEqual( of( "CL008" ), { id: "CL008", kind: "code-list", name: "CL008", state: "none" } );
        assert.deepEqual( of( SEED.ePrescription.spec ), { id: SEED.ePrescription.spec, kind: "module", name: "Е-рецепта", state: "none" } );
        assert.deepEqual( of( "rules" ), { id: "rules", kind: "rules", name: "Бизнес правила", state: "development" }, "the seed's rules are in development" );
        assert.deepEqual( editor.limits, LIMITS );
        // A limited editor is offered theirs alone, whatever the session's limit says to anyone else.
        const limited = await dataOf( await view( "upload-specs", sessions.get( "editor-cl009" ) ), "editor-cl009" );
        assert.deepEqual( limited.specs.map( ( one ) => one.id ), [ "CL009" ] );
        for ( const username of [ "reader", "nobody", "admin" ] ) {
            assert.equal( ( await view( "upload-specs", sessions.get( username ) ) ).status, 403, username );
        }
    } );

    it( "serves the Upload screen to an editor only, and lights its sidebar entry", async () => {
        const screen = ( session ) => fetch( `${ portal.url }/app/upload`, { redirect: "manual", headers: { accept: "text/html", "hx-request": "true", cookie: session.cookie } } );
        const html = await screen( sessions.get( "editor" ) );
        assert.equal( html.status, 200 );
        const text = await html.text();
        assert.match( text, /x-data="tiStudioUpload"/ );
        assert.doesNotMatch( text, /x-html/ );
        for ( const username of [ "reader", "nobody", "admin" ] ) {
            assert.equal( ( await screen( sessions.get( username ) ) ).status, 403, username );
        }
        const config = await dataOf( await view( "config", sessions.get( "editor" ) ), "config" );
        assert.equal( config.sidebarNavMapping.upload, "upload" );
        assert.equal( config.studio.editor, true );
    } );

    describe( "the Upload screen, in Chromium", () => {
        let browser = null;
        let skip = null;
        let cl008 = null;

        before( async () => {
            const { chromium } = require( "playwright" );
            try {
                browser = await chromium.launch();
            } catch ( error ) {
                if ( IN_CI ) {
                    throw new Error( "Chromium is not installed: CI runs `npx playwright install --with-deps chromium` first.", { cause: error } );
                }
                skip = "Chromium is not installed (npx playwright install chromium)";
                return;
            }
            cl008 = Buffer.from( codeListCsv( await changedList( "CL008" ) ) );
        } );
        after( async () => {
            if ( browser !== null ) {
                await browser.close();
            }
        } );

        const open = async ( username, language ) => {
            const context = await browser.newContext();
            const page = await context.newPage();
            const session = await signIn( portal.url, username );
            await context.addCookies( session.cookie.split( "; " ).map( ( pair ) => ( { name: pair.slice( 0, pair.indexOf( "=" ) ), value: pair.slice( pair.indexOf( "=" ) + 1 ), url: portal.url } ) ) );
            await page.goto( new URL( `/language/${ language }`, portal.url ).href );
            await page.goto( new URL( "/app/upload", portal.url ).href );
            await page.waitForSelector( "#ti-upload-spec option[value=\"CL008\"]", { state: "attached" } );
            await page.waitForLoadState( "networkidle" );
            return { context, page };
        };
        // The uploads a page sends, by step, from now on.
        const posts = ( page ) => {
            const sent = [];
            page.on( "request", ( request ) => request.method() === "POST" && new URL( request.url() ).pathname.startsWith( "/app/upload/" )
                && sent.push( `${ new URL( request.url() ).pathname } ${ new URL( request.url() ).searchParams.get( "step" ) }` ) );
            return sent;
        };
        const disabled = ( page, selector ) => page.$eval( selector, ( element ) => element.disabled );
        const choose = ( page, name, buffer ) => page.setInputFiles( "#ti-upload-file", { name: name, mimeType: "text/csv", buffer: buffer } );
        const answerOf = ( page, step ) => page.waitForResponse( ( one ) => one.request().method() === "POST" && new URL( one.url() ).searchParams.get( "step" ) === step );
        const statusText = ( page ) => page.$eval( "#ti-upload-status", ( element ) => element.textContent.trim() );
        // Holds the next upload of a step, as a slow network would: the server answers at once, and the page gets that answer
        // only on `release()`. `arrived` settles once the request is held.
        const held = async ( page, step ) => {
            let arrive = null;
            let release = null;
            const arrived = new Promise( ( resolve ) => {
                arrive = resolve;
            } );
            const released = new Promise( ( resolve ) => {
                release = resolve;
            } );
            let armed = true;
            await page.route( ( url ) => url.pathname.startsWith( "/app/upload/" ), async ( route ) => {
                if ( !armed || new URL( route.request().url() ).searchParams.get( "step" ) !== step ) {
                    await route.fallback();
                    return;
                }
                armed = false;
                const response = await route.fetch();
                arrive();
                await released;
                await route.fulfill( { response: response } ).catch( () => {} );
            } );
            return { arrived: arrived, release: release };
        };
        const twice = ( page, method ) => page.evaluate( `( () => { const data = Alpine.$data( document.querySelector( '[x-data="tiStudioUpload"]' ) ); data.${ method }(); data.${ method }(); } )()` );

        it( "enables Load only after a check of that very file for that spec", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor", "bg" );
            await page.selectOption( "#ti-upload-spec", "CL008" );
            assert.deepEqual( [ await disabled( page, "#ti-upload-check" ), await disabled( page, "#ti-upload-load" ) ], [ true, true ], "no file yet" );
            await choose( page, "CL008.csv", cl008 );
            assert.deepEqual( [ await disabled( page, "#ti-upload-check" ), await disabled( page, "#ti-upload-load" ) ], [ false, true ], "a file, not yet checked" );
            // The chosen spec is named beside the file, before anything is sent: a CSV does not say which list it is.
            assert.match( await page.$eval( "#ti-upload-target", ( element ) => element.textContent ), /CL008/ );
            const checked = answerOf( page, "check" );
            await page.click( "#ti-upload-check" );
            await checked;
            await page.waitForFunction( () => !document.querySelector( "#ti-upload-load" ).disabled );
            assert.match( await page.$eval( "#ti-upload-result", ( element ) => element.textContent ), /CL008/, "the result names the spec again" );
            assert.match( await page.$eval( "#ti-upload-result", ( element ) => element.textContent ), new RegExp( labels.upload.added.bg ) );
            // Another spec: Load waits for a new check, and coming back does not bring the old one back.
            await page.selectOption( "#ti-upload-spec", "CL009" );
            assert.equal( await disabled( page, "#ti-upload-load" ), true, "another spec" );
            await page.selectOption( "#ti-upload-spec", "CL008" );
            assert.equal( await disabled( page, "#ti-upload-load" ), true, "the spec chosen again" );
            await page.click( "#ti-upload-check" );
            await page.waitForFunction( () => !document.querySelector( "#ti-upload-load" ).disabled );
            // Another file of the same name: Load waits for a new check.
            await choose( page, "CL008.csv", Buffer.concat( [ cl008, Buffer.from( "\r\n" ) ] ) );
            assert.equal( await disabled( page, "#ti-upload-load" ), true, "another file" );
            await browserContext.close();
        } );

        // Load is the last successful check's: a check of the same file that is then refused, for its time, a fault or a full
        // gate, leaves nothing checked, and so nothing to load.
        it( "takes Load away when a check of the same file is refused", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor", "bg" );
            await page.selectOption( "#ti-upload-spec", "CL008" );
            await choose( page, "CL008.csv", cl008 );
            const checked = answerOf( page, "check" );
            await page.click( "#ti-upload-check" );
            await checked;
            await page.waitForFunction( () => !document.querySelector( "#ti-upload-load" ).disabled );
            // The server's answer to a full gate, as the framework's error handler writes it.
            await page.route( ( url ) => url.pathname === "/app/upload/CL008", ( route ) => route.fulfill( { status: 503, contentType: "application/json; charset=utf-8",
                headers: { "cache-control": "no-store" }, body: JSON.stringify( { isSuccessful: false, message: "busy",
                    exception: { code: 4002, label: "system.exceptions.4002", httpCode: 503, data: { details: "studio.refused.upload.busy" } } } ) } ) );
            const refused = answerOf( page, "check" );
            await page.click( "#ti-upload-check" );
            await refused;
            await page.waitForFunction( ( text ) => document.querySelector( "#ti-upload-status" ).textContent.includes( text ), labels.refused.upload.busy.bg );
            assert.equal( await disabled( page, "#ti-upload-load" ), true, "nothing checked to load" );
            assert.equal( await page.$( "#ti-upload-result" ), null, "the earlier result is gone with it" );
            await browserContext.close();
        } );

        it( "refuses a file over the limit without sending it", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor", "en" );
            const sent = posts( page );
            await page.selectOption( "#ti-upload-spec", "CL008" );
            await choose( page, "CL008.csv", Buffer.alloc( LIMITS.maxBytes + 1, 0x61 ) );
            assert.equal( await disabled( page, "#ti-upload-check" ), true );
            assert.match( await statusText( page ), new RegExp( labels.refused.upload.size.en ) );
            await page.evaluate( "Alpine.$data( document.querySelector( '[x-data=\"tiStudioUpload\"]' ) ).check()" );
            await page.waitForTimeout( 300 );
            assert.deepEqual( sent, [], "nothing was sent" );
            await browserContext.close();
        } );

        // Measured in Step 1: Chromium sends the whole body before it reads an answer, so a server that stopped reading left it
        // waiting for the request timeout, and one that closed the connection reset it ("Failed to fetch"). Sent past the
        // screen's own check, as a script could. Chromium always says a Blob's length, so this is the refusal by length; a
        // streamed body, counted as it comes, is the Node client's test above, since Chromium streams no body over HTTP/1.1.
        it( "answers a file over the limit sent anyway with the 413, which Chromium receives", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor", "en" );
            const answer = await page.evaluate( `( async () => {
                const token = Alpine.store( "tiToolbox" ).getCookie( "ti-xsrf-token" );
                const send = ( body ) => fetch( "/app/upload/CL008?step=check", { method: "POST", body: body, signal: AbortSignal.timeout( 20000 ),
                    headers: { "Accept": "application/json", "Content-Type": "application/octet-stream", "X-Upload-Name": "CL008.csv", "x-xsrf-token": token } } )
                    .then( async ( response ) => response.status + " " + ( await response.json() ).exception.data.details, ( error ) => "failed: " + error.message );
                return [ await send( new Blob( [ new Uint8Array( 32 * 1024 * 1024 ) ] ) ), await send( new Blob( [ new Uint8Array( ${ LIMITS.maxBytes + 1 } ) ] ) ) ];
            } )()` );
            assert.deepEqual( answer, [ "413 studio.refused.upload.size", "413 studio.refused.upload.size" ] );
            await browserContext.close();
        } );

        it( "shows a check and a load as working, sends each once, and records the file's own name", { timeout: 60000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor", "bg" );
            const sent = posts( page );
            const name = "Номенклатура CL008 – списък.csv";
            await page.selectOption( "#ti-upload-spec", "CL008" );
            await choose( page, name, cl008 );
            const hold = await held( page, "check" );
            await twice( page, "check" );
            await hold.arrived;
            assert.equal( await page.$eval( "#ti-upload-work", ( element ) => element.getAttribute( "aria-busy" ) ), "true" );
            assert.equal( await statusText( page ), labels.upload[ "working-check" ].bg );
            assert.deepEqual( [ await disabled( page, "#ti-upload-check" ), await disabled( page, "#ti-upload-load" ) ], [ true, true ], "both held while it works" );
            hold.release();
            await page.waitForFunction( () => !document.querySelector( "#ti-upload-load" ).disabled );
            assert.equal( await page.$eval( "#ti-upload-work", ( element ) => element.getAttribute( "aria-busy" ) ), null );
            // The load held as the check was: a CL011 load takes 10-17 s on PostgreSQL (Task 4c), and only a held answer shows what the screen
            // says meanwhile (CodeRabbit on PR 11).
            const loaded = answerOf( page, "load" );
            const holdLoad = await held( page, "load" );
            await twice( page, "confirmLoad" );
            try {
                await holdLoad.arrived;
                assert.equal( await page.$eval( "#ti-upload-work", ( element ) => element.getAttribute( "aria-busy" ) ), "true", "busy while it loads" );
                assert.equal( await statusText( page ), labels.upload[ "working-load" ].bg );
                assert.deepEqual( [ await disabled( page, "#ti-upload-check" ), await disabled( page, "#ti-upload-load" ) ], [ true, true ], "both held while it loads" );
            } finally {
                holdLoad.release();
            }
            await loaded;
            await page.waitForFunction( ( text ) => document.querySelector( "#ti-upload-status" ).textContent.includes( text ), labels.upload.loaded.bg );
            // A load answers no counts of its own: the check's, shown under "Loaded", said "added 1" for an entry another editor's load had
            // already added in between (CodeRabbit on PR 11).
            assert.doesNotMatch( await page.$eval( "#ti-upload-result", ( element ) => element.textContent ), new RegExp( labels.upload.added.bg ), "no counts from the check" );
            assert.deepEqual( sent, [ "/app/upload/CL008 check", "/app/upload/CL008 load" ], "each step once" );
            const recorded = await withDatabase( async ( db ) => lastUpload( db, ( await findVersion( db, "CL008", { stage: "development" } ) ).id ) );
            assert.equal( recorded.file.name, name );
            // Loaded, the file is not loaded again without a new check.
            assert.equal( await disabled( page, "#ti-upload-load" ), true, "after the load" );
            await browserContext.close();
        } );
    } );

    // Last: it leaves CL009's development version under review.
    it( "a version under review is refused with its label", async () => {
        const editor = sessions.get( "editor" );
        await withDatabase( async ( db ) => submitRelease( db, { versions: [ ( await findVersion( db, "CL009", { stage: "development" } ) ).id ],
            summary: { bg: "Синтетично издание за тестовете", en: "A synthetic release for the tests" }, actor: "local:editor", now: new Date() } ) );
        const before = await snapshot();
        await assertRefused( await upload( "CL009", "load", editor, csv ), 422, "studio.refused.under-review", "load" );
        assert.equal( await snapshot(), before, "nothing changed" );
        // A check writes nothing, so it still answers: the screen says why Load is refused before it is pressed.
        assert.equal( ( await dataOf( await upload( "CL009", "check", editor, csv ), "check" ) ).written, false );
        const offered = await dataOf( await view( "upload-specs", editor ), "upload-specs" );
        assert.equal( offered.specs.find( ( one ) => one.id === "CL009" ).state, "review" );
    } );
} );
