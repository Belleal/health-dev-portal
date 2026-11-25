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
 * The limits an upload is read under (plan 9b, Task 6): the importer's measured defaults and how many uploads run at
 * once, each one the configuration names replaced, and a configuration that names a limit wrongly refused as the portal
 * is made, not at the first upload.
 */

const { describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { Readable } = require( "node:stream" );
const { DEFAULT_LIMITS } = require( "@health-dev-portal/importer/upload" );
const { readBody, uploadLimits } = require( "#studio/upload" );

describe( "The upload limits", () => {

    it( "are the importer's defaults and two uploads at once, each one the configuration names replaced", () => {
        assert.deepEqual( uploadLimits(), { ...DEFAULT_LIMITS, concurrent: 2 } );
        assert.deepEqual( uploadLimits( null ), { ...DEFAULT_LIMITS, concurrent: 2 } );
        assert.deepEqual( uploadLimits( { maxBytes: 1024, concurrent: 1 } ), { ...DEFAULT_LIMITS, maxBytes: 1024, concurrent: 1 } );
        assert.ok( Object.isFrozen( uploadLimits( {} ) ) );
    } );

    it( "refuse a name that is no limit, a value that is no positive number, and a time setTimeout cannot keep", () => {
        for ( const configured of [ { maxByte: 1024 }, { maxBytes: 0 }, { maxBytes: -1 }, { maxBytes: "1024" }, { timeoutMs: Infinity }, { maxMemoryMb: NaN },
            { timeoutMs: 2147483648 }, { concurrent: 0 }, { concurrent: 1.5 }, { concurrent: "2" } ] ) {
            assert.throws( () => uploadLimits( configured ), TypeError, JSON.stringify( configured ) );
        }
        assert.equal( uploadLimits( { timeoutMs: 2147483647 } ).timeoutMs, 2147483647 );
    } );

    // A block that is no object has no names to check: `false`, a number or a list read as no limits named, and the start went on with the
    // defaults while the operator believed theirs in force (CodeRabbit on PR 11).
    it( "refuse a configuration that is no object of limits", () => {
        for ( const configured of [ false, true, 0, 1024, "", [], [ 1024 ] ] ) {
            assert.throws( () => uploadLimits( configured ), TypeError, JSON.stringify( configured ) );
        }
    } );
} );

// The request outlives the read: it lives through the check or the load, 10-17 s for CL011 on PostgreSQL. A listener left
// on it keeps, through `resolve` and the promise it settled, the joined body reachable all that while (32 MiB still held
// after gc, measured in the review of fix round 1). So every outcome leaves the request's listeners as it found them.
describe( "Reading an upload's body", () => {

    const EVENTS = [ "data", "end", "error", "close" ];
    // A request's body as a stream: what readBody reads of an IncomingMessage. `complete` stays unset, as for a body cut
    // short; one read whole ends before it closes.
    const request = () => new Readable( { read() {} } );
    const listenersOf = ( stream ) => EVENTS.map( ( event ) => stream.listenerCount( event ) );

    it( "lets go of every listener it attached once it has the body", async () => {
        const stream = request();
        const before = listenersOf( stream );
        const reading = readBody( stream, 1024 );
        stream.push( Buffer.from( "key,description_bg\r\n" ) );
        stream.push( Buffer.from( "1,Едно\r\n" ) );
        stream.push( null );
        assert.equal( ( await reading ).toString( "utf8" ), "key,description_bg\r\n1,Едно\r\n" );
        assert.deepEqual( listenersOf( stream ), before );
    } );

    it( "lets go of them when it refuses a body over the limit, and lets the rest flow by", async () => {
        const stream = request();
        const before = listenersOf( stream );
        const reading = readBody( stream, 8 );
        stream.push( Buffer.alloc( 16, 0x61 ) );
        await assert.rejects( reading, ( error ) => error.httpCode === 413 && error.data.details === "studio.refused.upload.size" );
        assert.deepEqual( listenersOf( stream ), before );
        // Still flowing, so the rest of the body is read and dropped and the client still sending is answered.
        assert.equal( stream.readableFlowing, true );
    } );

    it( "lets go of them when the client goes away halfway", async () => {
        const stream = request();
        const before = listenersOf( stream );
        const reading = readBody( stream, 1024 );
        stream.push( Buffer.from( "key," ) );
        stream.destroy();
        await assert.rejects( reading, ( error ) => error.httpCode === 400 );
        assert.deepEqual( listenersOf( stream ), before );
    } );

    it( "refuses a request already gone, attaching nothing", async () => {
        const stream = request();
        stream.destroy();
        await assert.rejects( readBody( stream, 1024 ), ( error ) => error.httpCode === 400 );
        assert.deepEqual( listenersOf( stream ), [ 0, 0, 0, 0 ] );
    } );
} );
