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
 * The shape of the work a large list costs (plan 9b, Task 4b), counted rather than timed: a timing threshold would fail
 * on a slow machine and pass a regression on a fast one. CL011 has 39,005 entries; an edit of one of them, and an upload
 * of all of them, each did about ten readings of every stored item, read the version's rows over again, and copied an
 * empty object per item, which held the server for 3 to 15 s. Each count below is per item and has a ceiling the old
 * work exceeded; the counts at twice the size stay twice as large, so none of the work grows faster than the list.
 */

const { before, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { readUpload } = require( "@health-dev-portal/importer/upload" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const { startDevelopment, loadUpload } = require( "#development" );
const { applyEdits } = require( "#editing" );
const { memoryStore } = require( "#files" );
const { migrateSchema } = require( "#schema" );
const { ensureSpec, loadItems, storeVersion } = require( "#versions" );
const { eachDatabase } = require( "./support/databases" );
const { BY_EDITOR } = require( "./support/lifecycle" );
const { codeListVersion } = require( "./support/models" );

const SIZES = Object.freeze( [ 500, 1000 ] );
const FILE = Object.freeze( { name: "list.csv", size: 1, sha256: "ab".repeat( 32 ) } );
const keys = ( size ) => Array.from( { length: size }, ( _, index ) => `K${ String( index ).padStart( 5, "0" ) }` );

// The database as the code under test sees it, counting how often each version's rows are read whole.
const counting = ( db, reads ) => ( {
    dialect: db.dialect,
    all: ( sql, params ) => {
        if ( /FROM items WHERE version_id = \?/.test( sql ) ) {
            reads.set( params[ 0 ], ( reads.get( params[ 0 ] ) || 0 ) + 1 );
        }
        return db.all( sql, params );
    },
    get: ( sql, params ) => db.get( sql, params ),
    run: ( sql, params ) => db.run( sql, params ),
    batch: ( statements ) => db.batch( statements ),
    close: () => db.close()
} );

// How often the work parses JSON, writes it, and clones with structuredClone, and how often it reads each version's rows.
const tally = async ( db, work ) => {
    const counts = { parse: 0, stringify: 0, clone: 0, reads: new Map() };
    const { parse, stringify } = JSON;
    const clone = globalThis.structuredClone;
    JSON.parse = ( ...args ) => {
        counts.parse += 1;
        return parse( ...args );
    };
    JSON.stringify = ( ...args ) => {
        counts.stringify += 1;
        return stringify( ...args );
    };
    globalThis.structuredClone = ( ...args ) => {
        counts.clone += 1;
        return clone( ...args );
    };
    try {
        await work( counting( db, counts.reads ) );
    } finally {
        JSON.parse = parse;
        JSON.stringify = stringify;
        globalThis.structuredClone = clone;
    }
    return counts;
};

eachDatabase( "A large list", ( db ) => {

    const store = memoryStore();
    const lists = new Map();
    before( async () => {
        await migrateSchema( db() );
        for ( const size of SIZES ) {
            const spec = `CL9${ String( size ).slice( 0, 2 ) }`;
            await ensureSpec( db(), spec, "code-list" );
            const content = codeListVersion( spec, keys( size ) );
            await storeVersion( db(), { spec: spec, kind: "code-list", number: "1.5.33", stage: "production", content: content, frozen: true } );
            lists.set( size, { spec: spec, content: content, development: await startDevelopment( db(), store, spec ) } );
        }
    } );

    // One edit of the entry in the middle of each list, counted.
    const edits = async () => {
        const counted = new Map();
        for ( const [ size, list ] of lists ) {
            const row = ( await loadItems( db(), list.development ) ).filter( ( item ) => item.kind === "entry" )[ size / 2 ];
            const data = JSON.parse( row.data );
            counted.set( size, await tally( db(), ( seen ) => applyEdits( seen, store, list.development, [ { op: "update", item: row.item_no, revision: row.revision,
                data: { ...data, description: { ...data.description, bg: "Променено" } } } ], BY_EDITOR ) ) );
        }
        return counted;
    };

    it( "an edit of one entry reads the version's rows once, and each item at most three times", async () => {
        for ( const [ size, counts ] of await edits() ) {
            const development = lists.get( size ).development;
            // Read back for the changelog, then for the hash, they were read three times.
            assert.equal( counts.reads.get( development ), 1, `rows of ${ size } read` );
            // Ten parses per item: decoded three times, compared through two parses a side twice, and parsed for anomalies it had none of.
            assert.ok( counts.parse <= 3 * size, `${ counts.parse } parses for ${ size } items` );
            // Compared by writing both sides out key by key, every item cost dozens.
            assert.ok( counts.stringify <= 4 * size, `${ counts.stringify } writings for ${ size } items` );
            // An empty object cloned per item, on every decoding.
            assert.ok( counts.clone <= 10, `${ counts.clone } clones for ${ size } items` );
        }
    } );

    it( "an upload of a whole list into its development version reads the version's rows twice, and each item at most six times", async () => {
        for ( const [ size, list ] of lists ) {
            const read = await readUpload( Buffer.from( codeListCsv( list.content ) ), { spec: list.spec, kind: "code-list", fileName: FILE.name } );
            const counts = await tally( db(), ( seen ) => loadUpload( seen, store, list.spec, read, { ...BY_EDITOR, file: FILE } ) );
            // Read before the write to keep the list's fields, for the write, for the check, and for the changelog: four times.
            assert.equal( counts.reads.get( list.development ), 2, `rows of ${ size } read` );
            // Each entry's source row changes, so its old and new fields are parsed to compare them: two of the six.
            assert.ok( counts.parse <= 6 * size, `${ counts.parse } parses for ${ size } items` );
            assert.ok( counts.stringify <= 8 * size, `${ counts.stringify } writings for ${ size } items` );
            assert.ok( counts.clone <= 10, `${ counts.clone } clones for ${ size } items` );
        }
    } );

    it( "grows no faster than the list: twice the entries, twice the work", async () => {
        const counted = await edits();
        const work = ( counts ) => counts.parse + counts.stringify + counts.clone;
        const [ small, large ] = SIZES.map( ( size ) => work( counted.get( size ) ) );
        const ratio = large / small;
        assert.ok( ratio > 1.8 && ratio < 2.2, `${ large } against ${ small }: ${ ratio.toFixed( 2 ) } times the work for twice the entries` );
    } );
} );
