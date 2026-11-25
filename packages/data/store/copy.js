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

const crypto = require( "node:crypto" );
const { insertStatements } = require( "#database" );
const { TABLES, migrateSchema } = require( "#schema" );

const PAGE = 1000;
// Each table's primary key, by which the source is read page by page. The order only has to hold within the source.
const KEYS = Object.freeze( {
    specs: "id", releases: "id", versions: "id", version_stages: "version_id, stage", items: "version_id, item_no", anomalies: "version_id, anomaly_no",
    changelog_entries: "id", resolutions: "version_id, spec_id", conflicts: "id", files: "hash", settings: "key", approved_items: "version_id, item_no",
    rounds: "id", round_versions: "round_id, version_id", comments: "id", release_events: "id", edit_log: "id", fixed_files: "version_id, name",
    status_updates: "id", maintenance_windows: "id", staff_people: "key", staff_grants: "person_key, role, spec", staff_grant_changes: "id", setting_changes: "id"
} );

const SELF = Object.freeze( [ "base_id", "replaces_id" ] );

const sha256 = ( bytes ) => crypto.createHash( "sha256" ).update( bytes ).digest( "hex" );

/**
 * A copy refused: the target holds data already, its schema is not the source's, or the source changed while it was
 * copied.
 *
 * @public
 */
class CopyTargetError extends Error {

    /**
     * @param {string} message
     */
    constructor( message ) {
        super( message );
        this.name = "CopyTargetError";
    }
}
module.exports.CopyTargetError = CopyTargetError;

const migrationsOf = async ( db ) => ( await db.all( "SELECT id FROM schema_migrations" ) ).map( ( row ) => row.id ).sort();

// Reads a table of the source page by page, in primary-key order, handing each page on, and returns a digest of all it
// read: two reads that give the same digest read the same rows.
const reading = async ( source, table, page ) => {
    const digest = crypto.createHash( "sha256" );
    for ( let offset = 0; ; offset += PAGE ) {
        const rows = await source.all( `SELECT * FROM ${ table } ORDER BY ${ KEYS[ table ] } LIMIT ? OFFSET ?`, [ PAGE, offset ] );
        if ( rows.length === 0 ) {
            return digest.digest( "hex" );
        }
        digest.update( JSON.stringify( rows ) );
        await page( rows );
    }
};

/**
 * Copies a whole database from one driver to the other, identities and history intact (design record §7.11), so work
 * done on the development deployment carries over at launch. The target is migrated first, and refused when its schema
 * differs from the source's or any table already holds a row. Tables are copied in an order in which every reference
 * already exists; a version's base is written in a second pass, since a version may come before its base.
 *
 * **Nothing may write to the source while it is copied**: the caller stops the portal, or holds a maintenance window,
 * for the whole copy. The source is read page by page, and no driver offers one snapshot across a copy (D1 has no read
 * transaction). So it is read a second time when the copy is done, and if it changed in between the copy is refused, and
 * the target, partly the old source, must be emptied and copied again. That second read catches a mistake; it is not a
 * snapshot, and does not replace stopping writes (CodeRabbit on #14).
 *
 * @method
 * @param {import( "#definitions" ).Database} source
 * @param {import( "#definitions" ).Database} target
 * @returns {Promise<Object<string, number>>} The rows copied, per table.
 * @throws {CopyTargetError}
 * @public
 */
module.exports.copyDatabase = async ( source, target ) => {
    await migrateSchema( target );
    const [ from, to ] = [ await migrationsOf( source ), await migrationsOf( target ) ];
    if ( from.join( "," ) !== to.join( "," ) ) {
        throw new CopyTargetError( `The target's schema (${ to.join( ", " ) }) is not the source's (${ from.join( ", " ) }).` );
    }
    for ( const table of TABLES ) {
        if ( ( await target.get( `SELECT COUNT(*) AS n FROM ${ table }` ) ).n > 0 ) {
            throw new CopyTargetError( `The target already holds ${ table }: a copy goes into an empty database.` );
        }
    }
    const counts = {};
    const digests = {};
    // A version names other versions — its base, and for a fix the version it replaces — which may come later in ID order,
    // so both are set once every version is in. A fix copied before what it replaced failed on the foreign key (final
    // review of plan 6b).
    const later = [];
    for ( const table of TABLES ) {
        counts[ table ] = 0;
        digests[ table ] = await reading( source, table, async ( rows ) => {
            const columns = Object.keys( rows[ 0 ] );
            const values = rows.map( ( row ) => columns.map( ( column ) => {
                if ( table === "versions" && SELF.includes( column ) && row[ column ] !== null ) {
                    later.push( { sql: `UPDATE versions SET ${ column } = ? WHERE id = ?`, params: [ row[ column ], row.id ] } );
                    return null;
                }
                return row[ column ];
            } ) );
            await target.batch( insertStatements( table, columns, values ) );
            counts[ table ] += rows.length;
        } );
    }
    if ( later.length ) {
        await target.batch( later );
    }
    // A row deleted or added while the source was paged shifted the pages after it, and the copy finished without it,
    // saying nothing (CodeRabbit on #14).
    for ( const table of TABLES ) {
        if ( await reading( source, table, async () => {} ) !== digests[ table ] ) {
            throw new CopyTargetError( `The source changed while it was copied (${ table }): stop writing to it, empty the target and copy again.` );
        }
    }
    return counts;
};

/**
 * Copies the files a database names from one store to another, skipping those the target already has. Every file is
 * checked against its name, the SHA-256 of its bytes, in both stores: a corrupt source file would be stored under
 * another name, and a corrupt target file would be taken as copied (CodeRabbit on #14).
 *
 * @method
 * @param {import( "#definitions" ).Database} db
 * @param {import( "#definitions" ).FileStore} from
 * @param {import( "#definitions" ).FileStore} to
 * @returns {Promise<number>} How many were copied.
 * @throws {Error} When the database names a file the source store does not have, or a file's bytes do not match its
 *     hash in either store.
 * @public
 */
module.exports.copyFiles = async ( db, from, to ) => {
    let copied = 0;
    for ( const { hash } of await db.all( "SELECT hash FROM files" ) ) {
        if ( await to.has( hash ) ) {
            const held = await to.get( hash );
            if ( held === null || sha256( held ) !== hash ) {
                throw new Error( `The file ${ hash } in the target store does not match its hash.` );
            }
            continue;
        }
        const bytes = await from.get( hash );
        if ( bytes === null ) {
            throw new Error( `The file ${ hash } is recorded but missing from the source store.` );
        }
        if ( sha256( bytes ) !== hash ) {
            throw new Error( `The file ${ hash } in the source store does not match its hash.` );
        }
        if ( await to.put( bytes ) !== hash ) {
            throw new Error( `The file ${ hash } was stored in the target under another hash.` );
        }
        copied += 1;
    }
    return copied;
};
