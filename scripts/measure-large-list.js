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
 * Measures what a large list costs the process that serves the public site (plan 9b, Task 4b): an upload of CL011
 * (39,005 entries), the start of its development version, and one edit of one of its entries, on SQLite. A measurement,
 * not a test: it prints the numbers and asserts none.
 *
 *     node scripts/measure-large-list.js [scenario ...]
 *
 * It needs the portal seed in .fixtures/portal/, which it only copies: every database it writes is a copy in a temporary
 * directory, removed at the end. Each scenario runs in a process of its own, so that one's garbage and caches are not the
 * next one's peak, and twice there, each time on a fresh copy of the same database: first in the new process (cold:
 * nothing cached, as after a restart), then again (warm: a frozen version read once stays cached, as in a server that
 * has been running). Each copy is read once before the call, so that the disk's first read of a new file is not counted.
 * MEASURE_REPEAT=<n> runs it all n times and adds the medians; MEASURE_PROFILE=<directory> passes --cpu-prof and
 * --heap-prof to each scenario's process.
 *
 * What it reports, per call:
 * - total: the call's wall time;
 * - longest stretch: the longest the event loop went without turning, by a chain of setImmediate turns (the SQLite
 *   driver runs each statement synchronously, so a stretch lasts until the data layer yields);
 * - peak RSS: the process's resident memory at its highest during the call, sampled every 2 ms by a worker thread,
 *   since the main thread cannot sample while it is held; it includes the sampler's own few megabytes.
 */

const childProcess = require( "node:child_process" );
const fs = require( "node:fs" );
const os = require( "node:os" );
const path = require( "node:path" );
const v8 = require( "node:v8" );
const { monitorEventLoopDelay, performance } = require( "node:perf_hooks" );
const { Worker } = require( "node:worker_threads" );

const SEED = path.resolve( __dirname, "..", ".fixtures", "portal", "seed.sqlite" );
const SPEC = "CL011";
const FILE = Object.freeze( { name: "CL011.csv", size: 1, sha256: "00".repeat( 32 ) } );
const BY = Object.freeze( { actor: "measure@example.test", now: new Date( "2026-11-20T10:00:00Z" ) } );
const MB = 1048576;

// Which database each scenario starts from: the seed as it is (no development version of CL011), or with one started.
const SCENARIOS = Object.freeze( {
    "check-start": { from: "seed", label: "checkUpload, no development version, unchanged" },
    "load-start": { from: "seed", label: "loadUpload, no development version (starts one), unchanged" },
    "start": { from: "seed", label: "startDevelopment" },
    "check": { from: "developed", label: "checkUpload, development version, unchanged" },
    "load": { from: "developed", label: "loadUpload, development version, unchanged" },
    "check-800": { from: "developed", label: "checkUpload, development version, 800 differences" },
    "load-800": { from: "developed", label: "loadUpload, development version, 800 differences" },
    "edit": { from: "developed", label: "applyEdits, one entry" }
} );

const data = ( name ) => require( `@health-dev-portal/data/${ name }` );

// The blueprint catalogue's store: a code list is checked against none.
const STORE = Object.freeze( { async get() {
    return null;
} } );

// The resident memory at its highest, sampled by a worker: the main thread is the one being measured, and is held.
const startSampler = async () => {
    const shared = new Int32Array( new SharedArrayBuffer( 8 ) );
    const worker = new Worker( `
        const { workerData } = require( "node:worker_threads" );
        const shared = new Int32Array( workerData );
        const pause = new Int32Array( new SharedArrayBuffer( 4 ) );
        while ( Atomics.load( shared, 1 ) === 0 ) {
            const mb = Math.ceil( process.memoryUsage.rss() / ${ MB } );
            if ( mb > Atomics.load( shared, 0 ) ) {
                Atomics.store( shared, 0, mb );
            }
            Atomics.wait( pause, 0, 0, 2 );
        }
    `, { eval: true, workerData: shared.buffer } );
    while ( Atomics.load( shared, 0 ) === 0 ) {
        await new Promise( ( resolve ) => setTimeout( resolve, 5 ) );
    }
    return {
        reset: () => Atomics.store( shared, 0, 0 ),
        peak: () => Math.max( Atomics.load( shared, 0 ), Math.ceil( process.memoryUsage.rss() / MB ) ),
        stop: async () => {
            Atomics.store( shared, 1, 1 );
            await worker.terminate();
        }
    };
};

// The longest gap between two setImmediate turns is the longest stretch the loop was held, whatever held it.
const startProbe = () => {
    const histogram = monitorEventLoopDelay( { resolution: 1 } );
    histogram.enable();
    let last = performance.now();
    let longest = 0;
    let turns = 0;
    let running = true;
    const tick = () => {
        const now = performance.now();
        longest = Math.max( longest, now - last );
        last = now;
        turns += 1;
        if ( running ) {
            setImmediate( tick );
        }
    };
    setImmediate( tick );
    return () => {
        running = false;
        // A loop that never turned has no tick to show it: the stretch still running is the one that counts.
        longest = Math.max( longest, performance.now() - last );
        histogram.disable();
        return { longestMs: Math.round( longest ), turns: turns };
    };
};

// A copy of a prepared database, read once so that the disk's first read of a new file is not the call's.
const copyOf = ( directory, from, name ) => {
    const database = path.join( directory, `${ name }.sqlite` );
    fs.copyFileSync( path.join( directory, `${ from }.sqlite` ), database );
    fs.readFileSync( database );
    return database;
};

// Child: one scenario, cold then warm, each on its own copy; the prepared inputs read back as they were written.
const runScenario = async ( name, directory ) => {
    const { openDatabase } = data( "database" );
    const { checkUpload, loadUpload, startDevelopment } = data( "development" );
    const { applyEdits } = data( "editing" );
    const read = v8.deserialize( fs.readFileSync( path.join( directory, name.endsWith( "-800" ) ? "edited.bin" : "unchanged.bin" ) ) );
    const edit = JSON.parse( fs.readFileSync( path.join( directory, "edit.json" ), "utf8" ) );
    const sampler = await startSampler();
    for ( const round of [ "cold", "warm" ] ) {
        const database = copyOf( directory, SCENARIOS[ name ].from, `${ name }-${ round }` );
        const db = await openDatabase( `sqlite:${ database }` );
        const work = {
            "check-start": () => checkUpload( db, STORE, SPEC, read ),
            "load-start": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "start": () => startDevelopment( db, STORE, SPEC ),
            "check": () => checkUpload( db, STORE, SPEC, read ),
            "load": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "check-800": () => checkUpload( db, STORE, SPEC, read ),
            "load-800": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "edit": () => applyEdits( db, STORE, edit.version, [ edit.edit ], BY )
        }[ name ];
        global.gc();
        const rssBefore = Math.ceil( process.memoryUsage.rss() / MB );
        sampler.reset();
        const stopProbe = startProbe();
        const started = performance.now();
        const result = await work();
        const totalMs = Math.round( performance.now() - started );
        const probe = stopProbe();
        const peakRssMb = sampler.peak();
        await db.close();
        fs.rmSync( database );
        const outcome = result && result.changes ? { changes: result.changes } : {};
        process.stdout.write( `${ JSON.stringify( { scenario: name, round: round, totalMs: totalMs, ...probe, rssBeforeMb: rssBefore, peakRssMb: peakRssMb, ...outcome } ) }\n` );
    }
    await sampler.stop();
};

// Child: the uploads as the real reader gives them, and a copy with a development version already started.
const prepare = async ( directory ) => {
    const { openDatabase } = data( "database" );
    const { findVersion, loadItems, loadVersion } = data( "versions" );
    const { startDevelopment } = data( "development" );
    const { readUpload } = require( "@health-dev-portal/importer/upload" );
    const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
    const developed = path.join( directory, "developed.sqlite" );
    fs.copyFileSync( path.join( directory, "seed.sqlite" ), developed );
    const db = await openDatabase( `sqlite:${ developed }` );
    const production = await findVersion( db, SPEC, { stage: "production" } );
    const content = ( await loadVersion( db, production.id ) ).content;
    const options = { spec: SPEC, kind: "code-list", fileName: FILE.name };
    // The file as the public site's download gives it, read by the real reader.
    fs.writeFileSync( path.join( directory, "unchanged.bin" ), v8.serialize( await readUpload( Buffer.from( codeListCsv( content ) ), options ) ) );
    // 100 entries removed, 500 changed and 200 added: Task 4's 800 differences.
    const edited = structuredClone( content );
    edited.list.entries.splice( 0, 100 );
    for ( let i = 0; i < 500; i++ ) {
        edited.list.entries[ 1000 + i ].description.bg = `Променено ${ i }`;
    }
    for ( let i = 0; i < 200; i++ ) {
        edited.list.entries.push( { ...edited.list.entries[ i ], key: `ZZ${ i }` } );
    }
    fs.writeFileSync( path.join( directory, "edited.bin" ), v8.serialize( await readUpload( Buffer.from( codeListCsv( edited ) ), options ) ) );
    const version = await startDevelopment( db, STORE, SPEC );
    // One entry in the middle of the list, its Bulgarian description changed.
    const row = ( await loadItems( db, version ) ).filter( ( item ) => item.kind === "entry" )[ 20000 ];
    const entry = JSON.parse( row.data );
    fs.writeFileSync( path.join( directory, "edit.json" ), JSON.stringify( { version: version, edit: { op: "update", item: row.item_no, revision: row.revision,
        data: { ...entry, description: { ...entry.description, bg: `${ entry.description.bg } (променено)` } } } } ) );
    await db.close();
    process.stdout.write( `${ JSON.stringify( { entries: content.list.entries.length, columns: content.list.columns.length } ) }\n` );
};

const child = ( args, extra = [] ) => childProcess.execFileSync( process.execPath, [ ...extra, "--expose-gc", __filename, ...args ], { encoding: "utf8", maxBuffer: 1 << 24,
    stdio: [ "ignore", "pipe", "inherit" ] } ).trim().split( "\n" ).map( ( line ) => JSON.parse( line ) );

const line = ( label, round, result ) => [ label.padEnd( 60 ), round.padEnd( 5 ), String( result.totalMs ).padStart( 9 ), String( result.longestMs ).padStart( 11 ),
    String( result.turns ).padStart( 6 ), `${ result.rssBeforeMb } MB`.padStart( 11 ), `${ result.peakRssMb } MB`.padStart( 9 ) ].join( " " );
const median = ( values ) => [ ...values ].sort( ( a, b ) => a - b )[ Math.floor( values.length / 2 ) ];

const main = () => {
    const wanted = process.argv.slice( 2 );
    const unknown = wanted.filter( ( name ) => !Object.hasOwn( SCENARIOS, name ) );
    if ( unknown.length ) {
        throw new TypeError( `Unknown scenario ${ unknown.join( ", " ) }: ${ Object.keys( SCENARIOS ).join( ", " ) }.` );
    }
    if ( !fs.existsSync( SEED ) ) {
        throw new Error( `The portal seed is not at ${ SEED }.` );
    }
    // A shared machine's other work moves single runs by a second or more: MEASURE_REPEAT=<n> runs each scenario n times,
    // each in a process of its own, and ends with the median of each column.
    const repeat = Math.max( 1, Number.parseInt( process.env.MEASURE_REPEAT || "1", 10 ) || 1 );
    const directory = fs.mkdtempSync( path.join( os.tmpdir(), "hdp-measure-" ) );
    const profile = process.env.MEASURE_PROFILE ? [ "--cpu-prof", "--heap-prof", `--cpu-prof-dir=${ path.resolve( process.env.MEASURE_PROFILE ) }`,
        `--heap-prof-dir=${ path.resolve( process.env.MEASURE_PROFILE ) }` ] : [];
    const runs = new Map();
    try {
        fs.copyFileSync( SEED, path.join( directory, "seed.sqlite" ) );
        const [ prepared ] = child( [ "--prepare", directory ] );
        console.log( `${ SPEC }: ${ prepared.entries } entries, ${ prepared.columns } columns; node ${ process.version }, SQLite, ${ os.cpus()[ 0 ].model }` );
        console.log( [ "scenario".padEnd( 60 ), "round", "total ms".padStart( 9 ), "longest ms".padStart( 11 ), "turns".padStart( 6 ), "RSS before".padStart( 11 ),
            "peak RSS".padStart( 9 ) ].join( " " ) );
        for ( let time = 0; time < repeat; time += 1 ) {
            for ( const name of wanted.length ? wanted : Object.keys( SCENARIOS ) ) {
                for ( const result of child( [ "--run", name, directory ], profile ) ) {
                    console.log( line( SCENARIOS[ name ].label, result.round, result ) + ( result.changes ? `  changes ${ JSON.stringify( result.changes ) }` : "" ) );
                    const key = `${ name }\u0000${ result.round }`;
                    runs.set( key, [ ...( runs.get( key ) || [] ), result ] );
                }
            }
        }
        if ( repeat > 1 ) {
            console.log( `\nmedian of ${ repeat } runs` );
            for ( const [ key, results ] of runs ) {
                const [ name, round ] = key.split( "\u0000" );
                const of = ( field ) => median( results.map( ( result ) => result[ field ] ) );
                console.log( line( SCENARIOS[ name ].label, round, { totalMs: of( "totalMs" ), longestMs: of( "longestMs" ), turns: of( "turns" ), rssBeforeMb: of( "rssBeforeMb" ),
                    peakRssMb: of( "peakRssMb" ) } ) + `  longest of all runs ${ Math.max( ...results.map( ( result ) => result.longestMs ) ) } ms` );
            }
        }
    } finally {
        fs.rmSync( directory, { recursive: true, force: true } );
    }
};

if ( process.argv[ 2 ] === "--prepare" ) {
    prepare( process.argv[ 3 ] ).catch( ( error ) => {
        console.error( error );
        process.exitCode = 1;
    } );
} else if ( process.argv[ 2 ] === "--run" ) {
    runScenario( process.argv[ 3 ], process.argv[ 4 ] ).catch( ( error ) => {
        console.error( error );
        process.exitCode = 1;
    } );
} else {
    main();
}
