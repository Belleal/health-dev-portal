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

const { DatabaseSync } = require( "node:sqlite" );
const { ConstraintError } = require( "#errors" );

// SQLITE_CONSTRAINT, the primary result code under every extended one: CHECK is 275, PRIMARYKEY 1555, UNIQUE 2067,
// FOREIGNKEY 787 (measured with node:sqlite on SQLite 3.53.1).
const SQLITE_CONSTRAINT = 19;
const CHECK = /^CHECK constraint failed: (\S+)$/;

// Prepared statements are cached per SQL text: a version of CL011 is thousands of the same multi-row insert. The cap
// keeps ad-hoc SQL from growing the cache without bound.
const CACHE_LIMIT = 200;

const translated = ( error ) => {
    if ( error && typeof error.errcode === "number" && ( error.errcode & 0xff ) === SQLITE_CONSTRAINT ) {
        const named = CHECK.exec( error.message );
        return new ConstraintError( error.message, named ? named[ 1 ] : null, error );
    }
    return error;
};

// node:sqlite returns null-prototype rows; callers compare them with deepEqual and spread them.
const plain = ( row ) => ( { ...row } );

// A turn of the event loop before each call. node:sqlite runs a statement synchronously, so a data-layer call that awaited
// only this driver never let the loop turn, however long it ran: an upload of CL011 held the process, and every request to
// it, for 5 to 15 s (plan 9b, Task 4b). The PostgreSQL driver lets the loop turn at every statement, as a round trip does;
// this one now does too, so a caller meets the same interleaving on both. A batch is still one transaction, run whole.
const turn = () => new Promise( ( resolve ) => setImmediate( resolve ) );

/**
 * The SQLite driver, over `node:sqlite` (design record §3.2). It is synchronous underneath; the interface is
 * asynchronous, and lets the event loop turn before each call, so a caller cannot tell it from the PostgreSQL or D1
 * driver.
 *
 * @private
 */
class SqliteDatabase {

    #db;
    #statements = new Map();

    /**
     * @param {string} location A file path, or `:memory:`.
     */
    constructor( location ) {
        this.#db = new DatabaseSync( location );
        // SQLite enforces foreign keys only when asked, per connection; D1 and PostgreSQL always do.
        this.#db.exec( "PRAGMA foreign_keys = ON" );
        // A statement that writes several rows, such as a version's items inserted twelve to a statement, keeps a journal of
        // its own so that a constraint failing half-way undoes that statement alone; by default SQLite spills it to a
        // temporary file. Measured on Windows (plan 9b, Task 4b), inserting CL011's 39,012 items took 2.3 to 4.0 s with the
        // file and 0.3 to 1.3 s in memory, and starting its development version went from 7.7 s to 4.1 s.
        this.#db.exec( "PRAGMA temp_store = MEMORY" );
    }

    get dialect() {
        return "sqlite";
    }

    #prepared( sql ) {
        let statement = this.#statements.get( sql );
        if ( !statement ) {
            if ( this.#statements.size >= CACHE_LIMIT ) {
                this.#statements.clear();
            }
            statement = this.#db.prepare( sql );
            this.#statements.set( sql, statement );
        }
        return statement;
    }

    #running( operation ) {
        try {
            return operation();
        } catch ( error ) {
            throw translated( error );
        }
    }

    async all( sql, params = [] ) {
        await turn();
        return this.#running( () => this.#prepared( sql ).all( ...params ).map( plain ) );
    }

    async get( sql, params = [] ) {
        await turn();
        const row = this.#running( () => this.#prepared( sql ).get( ...params ) );
        return row ? plain( row ) : null;
    }

    async run( sql, params = [] ) {
        await turn();
        return { changes: Number( this.#running( () => this.#prepared( sql ).run( ...params ) ).changes ) };
    }

    async batch( statements ) {
        await turn();
        this.#db.exec( "BEGIN" );
        try {
            const results = statements.map( ( statement ) => ( { changes: Number( this.#prepared( statement.sql ).run( ...statement.params ).changes ) } ) );
            this.#db.exec( "COMMIT" );
            return results;
        } catch ( error ) {
            // SQLite rolls back by itself after some errors (SQLITE_FULL, SQLITE_IOERR, SQLITE_NOMEM); rolling back again
            // threw "no transaction is active", which replaced the error a caller needs (CodeRabbit on #14).
            try {
                if ( this.#db.isTransaction ) {
                    this.#db.exec( "ROLLBACK" );
                }
            } catch {
                // The batch's own error is the one to report.
            }
            throw translated( error );
        }
    }

    async close() {
        this.#statements.clear();
        this.#db.close();
    }
}

/**
 * Opens a SQLite database.
 *
 * @method
 * @param {string} location A file path, or `:memory:`.
 * @returns {import( "#definitions" ).Database}
 * @public
 */
module.exports.openSqlite = ( location ) => new SqliteDatabase( location );
