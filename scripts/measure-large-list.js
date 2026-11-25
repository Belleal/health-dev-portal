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
 * Measures what a large list costs the process that serves the public site (plan 9b, Tasks 4b and 4c): an upload of CL011
 * (39,005 entries), the start of its development version, and one edit of one of its entries, on SQLite or PostgreSQL. A
 * measurement, not a test: it prints the numbers and asserts none.
 *
 *     node scripts/measure-large-list.js [scenario ...]
 *     MEASURE_POSTGRES_URL=postgres://… node scripts/measure-large-list.js [scenario ...]
 *
 * It needs the portal seed in .fixtures/portal/, which it only copies: every database it writes is a copy in a temporary
 * directory, removed at the end. With MEASURE_POSTGRES_URL it measures PostgreSQL instead: the seed, and the copy with a
 * development version started, are each copied into a database of their own on that server by `copyDatabase` (what
 * hdp-copy runs), and every call runs on a database made from one of them, all dropped at the end. The URL's own database
 * is only connected to, to create and drop them. The URL may carry a password, so it is read from the environment alone
 * and never printed.
 *
 * Each scenario runs in a process of its own, so that one's garbage and caches are not the next one's peak, and twice
 * there, each time on a fresh copy of the same database: first in the new process (cold: nothing cached, as after a
 * restart), then again (warm: a frozen version read once stays cached, as in a server that has been running). Each copy is
 * read once before the call, so that the disk's first read of it is not counted. MEASURE_REPEAT=<n> runs it all n times
 * and adds the medians; MEASURE_PROFILE=<directory> passes --cpu-prof and --heap-prof to each scenario's process.
 *
 * What it reports, per call:
 * - total: the call's wall time;
 * - longest stretch: the longest the event loop went without turning, by a chain of setImmediate turns;
 * - peak RSS: the process's resident memory at its highest during the call, sampled every 2 ms by a worker thread,
 *   since the main thread cannot sample while it is held; it includes the sampler's own few megabytes, and on PostgreSQL
 *   none of the server's;
 * - statements: every all, get and run, and every statement of every batch;
 * - round trips: on PostgreSQL, each statement, and a batch's BEGIN and COMMIT;
 * - batches: the time of every batch together; the longest, the write transaction, from BEGIN to COMMIT, with its
 *   statements and, on PostgreSQL, its time per round trip; and the next longest, an upload's changelog refresh, with its
 *   statements;
 * - on PostgreSQL, an estimate of the total over a network that adds 0.5 ms and 1 ms to every round trip: the round
 *   trips times the latency, added to the measured total. A local server is a floor, not a data centre.
 */

const childProcess = require( "node:child_process" );
const crypto = require( "node:crypto" );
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
// The server to measure on, or none for SQLite. Never printed: it may carry a password.
const POSTGRES = process.env.MEASURE_POSTGRES_URL;
// The network latency the estimates add to each round trip, in milliseconds.
const LATENCIES = Object.freeze( [ 0.5, 1 ] );

// Which database each scenario starts from: the seed as it is (no development version of CL011), or with one started; and
// which upload it reads: the list as downloaded, with Task 4's 800 differences, or with every entry's description changed,
// which gives the changelog 39,005 new entries.
const SCENARIOS = Object.freeze( {
    "check-start": { from: "seed", upload: "unchanged", label: "checkUpload, no development version, unchanged" },
    "load-start": { from: "seed", upload: "unchanged", label: "loadUpload, no development version (starts one), unchanged" },
    "start": { from: "seed", upload: "unchanged", label: "startDevelopment" },
    "check": { from: "developed", upload: "unchanged", label: "checkUpload, development version, unchanged" },
    "load": { from: "developed", upload: "unchanged", label: "loadUpload, development version, unchanged" },
    "check-800": { from: "developed", upload: "edited", label: "checkUpload, development version, 800 differences" },
    "load-800": { from: "developed", upload: "edited", label: "loadUpload, development version, 800 differences" },
    "load-all": { from: "developed", upload: "changed", label: "loadUpload, development version, every entry changed" },
    "edit": { from: "developed", upload: "unchanged", label: "applyEdits, one entry" }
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

// The URL of another database on the same server as MEASURE_POSTGRES_URL's.
const databaseUrl = ( name ) => {
    const url = new URL( POSTGRES );
    url.pathname = `/${ name }`;
    return url.toString();
};

// One statement on the URL's own database: a database cannot be created from, or dropped by, a connection to itself.
const onServer = async ( sql ) => {
    const server = await data( "database" ).openDatabase( POSTGRES );
    try {
        await server.run( sql );
    } finally {
        await server.close();
    }
};

// A copy of a prepared database, read once so that the disk's first read of it is not the call's. On PostgreSQL, a
// database made from the prepared one as its template, its items read whole once.
const copyOf = async ( directory, from, name ) => {
    const { openDatabase } = data( "database" );
    if ( POSTGRES ) {
        await onServer( `CREATE DATABASE ${ name } TEMPLATE ${ from }` );
        const db = await openDatabase( databaseUrl( name ) );
        await db.get( "SELECT COUNT( * ) AS n, SUM( LENGTH( data ) ) AS size FROM items" );
        return { db: db, remove: async () => onServer( `DROP DATABASE ${ name } WITH ( FORCE )` ) };
    }
    const database = path.join( directory, `${ name }.sqlite` );
    fs.copyFileSync( path.join( directory, `${ from }.sqlite` ), database );
    fs.readFileSync( database );
    return { db: await openDatabase( `sqlite:${ database }` ), remove: async () => fs.rmSync( database ) };
};

// The database as the call sees it, counting what it sends. Each all, get and run is one statement and one round trip; a
// batch is its statements, and on PostgreSQL each is a round trip of its own, as are its BEGIN and COMMIT. A batch is
// timed whole, as the transaction it is, and the two longest are kept: an upload's write, and its changelog's refresh.
const counting = ( db ) => {
    const counts = { statements: 0, roundTrips: 0, batchMs: 0, longestBatchMs: 0, longestBatchStatements: 0, nextBatchMs: 0, nextBatchStatements: 0 };
    const single = ( method ) => ( sql, params ) => {
        counts.statements += 1;
        counts.roundTrips += 1;
        return db[ method ]( sql, params );
    };
    return {
        counts: counts,
        db: {
            dialect: db.dialect,
            all: single( "all" ),
            get: single( "get" ),
            run: single( "run" ),
            batch: async ( statements ) => {
                const started = performance.now();
                try {
                    return await db.batch( statements );
                } finally {
                    const ms = performance.now() - started;
                    counts.statements += statements.length;
                    counts.roundTrips += statements.length + 2;
                    counts.batchMs += ms;
                    if ( ms > counts.longestBatchMs ) {
                        counts.nextBatchMs = counts.longestBatchMs;
                        counts.nextBatchStatements = counts.longestBatchStatements;
                        counts.longestBatchMs = ms;
                        counts.longestBatchStatements = statements.length;
                    } else if ( ms > counts.nextBatchMs ) {
                        counts.nextBatchMs = ms;
                        counts.nextBatchStatements = statements.length;
                    }
                }
            },
            close: () => db.close()
        }
    };
};

// Child: one scenario, cold then warm, each on its own copy; the prepared inputs read back as they were written.
const runScenario = async ( name, directory, prefix ) => {
    const read = v8.deserialize( fs.readFileSync( path.join( directory, `${ SCENARIOS[ name ].upload }.bin` ) ) );
    const edit = JSON.parse( fs.readFileSync( path.join( directory, "edit.json" ), "utf8" ) );
    const sampler = await startSampler();
    // The sampler's worker is stopped, and each copy closed and removed, whatever the scenario does: left running after a scenario that
    // failed, the worker kept this child alive, and the parent's execFileSync waited for it for good (CodeRabbit on PR 11). The scenario's
    // own error is what the child reports.
    try {
        for ( const round of [ "cold", "warm" ] ) {
            await runRound( name, directory, prefix, round, sampler, read, edit );
        }
    } finally {
        await sampler.stop();
    }
};

// One round of a scenario on its own copy, which is closed and removed whatever the scenario does.
const runRound = async ( name, directory, prefix, round, sampler, read, edit ) => {
    const { checkUpload, loadUpload, startDevelopment } = data( "development" );
    const { applyEdits } = data( "editing" );
    const copy = POSTGRES ? await copyOf( directory, `${ prefix }_${ SCENARIOS[ name ].from }`, `${ prefix }_run` )
        : await copyOf( directory, SCENARIOS[ name ].from, `${ name }-${ round }` );
    try {
        const { counts, db } = counting( copy.db );
        const work = {
            "check-start": () => checkUpload( db, STORE, SPEC, read ),
            "load-start": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "start": () => startDevelopment( db, STORE, SPEC ),
            "check": () => checkUpload( db, STORE, SPEC, read ),
            "load": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "check-800": () => checkUpload( db, STORE, SPEC, read ),
            "load-800": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "load-all": () => loadUpload( db, STORE, SPEC, read, { ...BY, file: FILE } ),
            "edit": () => applyEdits( db, STORE, edit.version, [ edit.edit ], BY )
        }[ name ];
        global.gc();
        const rssBefore = Math.ceil( process.memoryUsage.rss() / MB );
        sampler.reset();
        // The probe's turns keep the loop alive as the sampler's worker does: stopped whatever the scenario does.
        const stopProbe = startProbe();
        const started = performance.now();
        let result = null;
        let totalMs = 0;
        let probe = null;
        try {
            result = await work();
            totalMs = Math.round( performance.now() - started );
        } finally {
            probe = stopProbe();
        }
        const peakRssMb = sampler.peak();
        const outcome = result && result.changes ? { changes: result.changes } : {};
        process.stdout.write( `${ JSON.stringify( { scenario: name, round: round, totalMs: totalMs, ...probe, rssBeforeMb: rssBefore, peakRssMb: peakRssMb,
            statements: counts.statements, roundTrips: counts.roundTrips, batchMs: Math.round( counts.batchMs ), longestBatchMs: Math.round( counts.longestBatchMs ),
            longestBatchStatements: counts.longestBatchStatements, nextBatchMs: Math.round( counts.nextBatchMs ), nextBatchStatements: counts.nextBatchStatements,
            ...outcome } ) }\n` );
    } finally {
        await copy.db.close();
        await copy.remove();
    }
};

// Child: the prepared seed and development copy, each copied into a PostgreSQL database of its own, as hdp-copy copies.
const preparePostgres = async ( directory, prefix ) => {
    const { openDatabase } = data( "database" );
    const { copyDatabase } = data( "copy" );
    for ( const from of [ "seed", "developed" ] ) {
        await onServer( `CREATE DATABASE ${ prefix }_${ from }` );
        const source = await openDatabase( `sqlite:${ path.join( directory, `${ from }.sqlite` ) }` );
        const target = await openDatabase( databaseUrl( `${ prefix }_${ from }` ) );
        try {
            await copyDatabase( source, target );
        } finally {
            await target.close();
            await source.close();
        }
    }
};

// Child: the uploads as the real reader gives them, and a copy with a development version already started.
const prepare = async ( directory, prefix ) => {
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
    // Every entry's Bulgarian description changed: a difference per entry, so 39,005 new changelog entries.
    const changed = structuredClone( content );
    changed.list.entries.forEach( ( one, i ) => {
        one.description.bg = `Променено ${ i }`;
    } );
    fs.writeFileSync( path.join( directory, "changed.bin" ), v8.serialize( await readUpload( Buffer.from( codeListCsv( changed ) ), options ) ) );
    const version = await startDevelopment( db, STORE, SPEC );
    // One entry in the middle of the list, its Bulgarian description changed.
    const row = ( await loadItems( db, version ) ).filter( ( item ) => item.kind === "entry" )[ 20000 ];
    const entry = JSON.parse( row.data );
    fs.writeFileSync( path.join( directory, "edit.json" ), JSON.stringify( { version: version, edit: { op: "update", item: row.item_no, revision: row.revision,
        data: { ...entry, description: { ...entry.description, bg: `${ entry.description.bg } (променено)` } } } } ) );
    await db.close();
    if ( POSTGRES ) {
        await preparePostgres( directory, prefix );
    }
    process.stdout.write( `${ JSON.stringify( { entries: content.list.entries.length, columns: content.list.columns.length } ) }\n` );
};

const child = ( args, extra = [] ) => childProcess.execFileSync( process.execPath, [ ...extra, "--expose-gc", __filename, ...args ], { encoding: "utf8", maxBuffer: 1 << 24,
    stdio: [ "ignore", "pipe", "inherit" ] } ).trim().split( "\n" ).map( ( line ) => JSON.parse( line ) );

// What a run reports, field by field; the medians are taken of each.
const FIELDS = Object.freeze( [ "totalMs", "longestMs", "turns", "rssBeforeMb", "peakRssMb", "statements", "roundTrips", "batchMs", "longestBatchMs",
    "longestBatchStatements", "nextBatchMs", "nextBatchStatements" ] );

// Each column's heading, width and value. Round trips, their time and the estimates are PostgreSQL's alone: SQLite runs in
// the process, with none.
const COLUMNS = Object.freeze( [
    [ "total ms", 9, ( result ) => result.totalMs ],
    [ "longest ms", 11, ( result ) => result.longestMs ],
    [ "turns", 6, ( result ) => result.turns ],
    [ "RSS before", 11, ( result ) => `${ result.rssBeforeMb } MB` ],
    [ "peak RSS", 9, ( result ) => `${ result.peakRssMb } MB` ],
    [ "statements", 11, ( result ) => result.statements ],
    [ "batches ms", 11, ( result ) => result.batchMs ],
    [ "longest batch", 14, ( result ) => `${ result.longestBatchMs } ms` ],
    [ "of statements", 14, ( result ) => result.longestBatchStatements ],
    [ "next batch", 11, ( result ) => `${ result.nextBatchMs } ms` ],
    [ "of statements", 14, ( result ) => result.nextBatchStatements ],
    ...( POSTGRES ? [
        [ "round trips", 12, ( result ) => result.roundTrips ],
        [ "ms per trip", 12, ( result ) => ( result.longestBatchMs / ( result.longestBatchStatements + 2 ) ).toFixed( 3 ) ],
        ...LATENCIES.map( ( latency ) => [ `est. +${ latency } ms`, 14, ( result ) => Math.round( result.totalMs + result.roundTrips * latency ) ] )
    ] : [] )
] );

const line = ( label, round, result ) => [ label.padEnd( 60 ), round.padEnd( 5 ), ...COLUMNS.map( ( [ , width, value ] ) => String( value( result ) ).padStart( width ) ) ]
    .join( " " );
const median = ( values ) => [ ...values ].sort( ( a, b ) => a - b )[ Math.floor( values.length / 2 ) ];

const main = async () => {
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
    // The databases this run makes on the server, named apart from any other run's.
    const prefix = `hdp_measure_${ crypto.randomBytes( 4 ).toString( "hex" ) }`;
    const runs = new Map();
    try {
        fs.copyFileSync( SEED, path.join( directory, "seed.sqlite" ) );
        const [ prepared ] = child( [ "--prepare", directory, prefix ] );
        console.log( `${ SPEC }: ${ prepared.entries } entries, ${ prepared.columns } columns; node ${ process.version }, ${ POSTGRES ? "PostgreSQL" : "SQLite" }, `
            + `${ os.cpus()[ 0 ].model }` );
        console.log( [ "scenario".padEnd( 60 ), "round", ...COLUMNS.map( ( [ heading, width ] ) => heading.padStart( width ) ) ].join( " " ) );
        for ( let time = 0; time < repeat; time += 1 ) {
            for ( const name of wanted.length ? wanted : Object.keys( SCENARIOS ) ) {
                for ( const result of child( [ "--run", name, directory, prefix ], profile ) ) {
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
                const medians = Object.fromEntries( FIELDS.map( ( field ) => [ field, median( results.map( ( result ) => result[ field ] ) ) ] ) );
                console.log( line( SCENARIOS[ name ].label, round, medians ) + `  longest of all runs ${ Math.max( ...results.map( ( result ) => result.longestMs ) ) } ms` );
            }
        }
    } finally {
        fs.rmSync( directory, { recursive: true, force: true } );
        if ( POSTGRES ) {
            for ( const from of [ "seed", "developed", "run" ] ) {
                await onServer( `DROP DATABASE IF EXISTS ${ prefix }_${ from } WITH ( FORCE )` );
            }
        }
    }
};

if ( process.argv[ 2 ] === "--prepare" ) {
    prepare( process.argv[ 3 ], process.argv[ 4 ] ).catch( ( error ) => {
        console.error( error );
        process.exitCode = 1;
    } );
} else if ( process.argv[ 2 ] === "--run" ) {
    runScenario( process.argv[ 3 ], process.argv[ 4 ], process.argv[ 5 ] ).catch( ( error ) => {
        console.error( error );
        process.exitCode = 1;
    } );
} else {
    main().catch( ( error ) => {
        console.error( error );
        process.exitCode = 1;
    } );
}
