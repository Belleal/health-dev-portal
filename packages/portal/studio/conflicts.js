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
 * Conflicts (plan 9b, Task 9; design §6.5, record §7.8): what an approved change carried into a development version clashed with
 * there, as a section of the Development screen shows it, and an editor's choice of the side to keep. Whoever may see the spec reads
 * its conflicts (`canSeeSpec`); only an editor of the spec settles one (`requireSpecOf`), never by the session's limit read directly.
 * Which choices settle a conflict is the data layer's to say: "combined" waits there for plan 10's editing screens, and is refused by
 * name.
 */

const exceptions = require( "@ti-engine/core/exceptions" );
const { findConflict, listConflicts, resolveConflict } = require( "@health-dev-portal/data/carry" );
const { listDevelopment } = require( "@health-dev-portal/data/development" );
const { EditConflictError } = require( "@health-dev-portal/data/editing" );
const { NEVER_COMPARED, canonical, sameValue } = require( "@health-dev-portal/spec-model/differences" );
const { RELEASE_STATUS } = require( "@health-dev-portal/spec-model/kinds" );
const { isRevision } = require( "#studio/development" );
const { refusalOf, refuse } = require( "#studio/refusals" );
const { canSeeSpec, editorSpecsOf, requireDevelopmentReader, requireEditor, requireSpecOf } = require( "#studio/roles" );

const isObject = ( value ) => value !== null && typeof value === "object" && !Array.isArray( value );
const hasOnly = ( object, keys ) => Object.keys( object ).every( ( key ) => keys.includes( key ) );
// PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021): an ID with one is refused here with a label, where the database would answer a 500.
const isText = ( value ) => typeof value === "string" && !value.includes( "\u0000" );
const isId = ( value ) => isText( value ) && value !== "";
const forbidden = () => exceptions.raise( exceptions.exceptionCode.E_SEC_UNAUTHORIZED_ACCESS, null, exceptions.httpCode.C_403 );
const actorOf = ( session ) => ( session.studio && session.studio.key ) || "";
// The choices a body may name: the two the data layer settles a conflict by, and "combined", which it refuses by name until plan 10, so that
// a crafted one is told why. Any other is refused here: the data layer names the choice in its sentence, and one with a quote in it made a
// sentence `refusalOf` does not know, which was a 500.
const CHOICES = Object.freeze( [ "upstream", "current", "combined" ] );
// The person's side is development's item as it is now, never the conflict's `current`, which is what development held when the change came
// and is never updated: shown that, beside the revision now, the screen offered a value neither choice acted on, and after an upload "keep the
// approved" overwrote the uploaded value unseen (Task 9's review, I1).
const SIDES = Object.freeze( [ "base", "upstream", "now" ] );

// A value in one line, as a person reads it: a text as itself, anything else as compact JSON with its keys in the model's one order, so that
// two sides holding the same fields in another order read alike. An empty text would show as nothing at all, so it is written as JSON too.
// The model's own writing and comparison, not a copy of them: a third copy compared fields the model never compares (plan 9b's final review).
const textOf = ( value ) => typeof value === "string" && value !== "" ? value : canonical( value );

// Whether a version is with the approver: its conflicts are its editor's to settle once it is returned, and the data layer refuses it meanwhile.
const underReview = ( release ) => release !== null && release.status === RELEASE_STATUS.REVIEW;

/**
 * A conflict as the screen shows it: the item's key, the item and revision a choice is made against, and each of the item's own fields that is not
 * the same on all three sides, with its value on each side in one line: before the approved change (`base`), after it (`upstream`), and in
 * development now (`now`), which is what both choices act on. A side that lacks the field, or the whole item, has `null`. An item whose
 * fields are the same on every side lists none. The sides are compared as the model compares content (`compareContents`): by `sameValue`,
 * and never in the fields it leaves out (`NEVER_COMPARED`), such as `source`, which every upload changes, since a file's rows are not the
 * workbook's.
 *
 * @method
 * @param {import( "@health-dev-portal/data/definitions" ).Conflict} conflict As `listConflicts` gives it.
 * @returns {{id: string, key: string, item: (number|null), revision: (number|null), fields: Array<{name: string, base: (string|null), upstream: (string|null),
 *     now: (string|null)}>}} The fields in the order the item first has them, from the base on.
 * @public
 */
module.exports.conflictOf = ( conflict ) => {
    const sides = Object.fromEntries( SIDES.map( ( side ) => [ side, isObject( conflict[ side ] ) ? conflict[ side ] : null ] ) );
    const valueOn = ( side, name ) => ( sides[ side ] !== null && Object.hasOwn( sides[ side ], name ) ) ? sides[ side ][ name ] : undefined;
    const names = [ ...new Set( SIDES.flatMap( ( side ) => sides[ side ] === null ? [] : Object.keys( sides[ side ] ) ) ) ].filter( ( name ) => !NEVER_COMPARED.includes( name ) );
    // A side that lacks the field differs from one that has it; those that have it differ when the model's comparison says they do.
    const differs = ( name ) => {
        const values = SIDES.map( ( side ) => valueOn( side, name ) );
        const present = values.filter( ( value ) => value !== undefined );
        return present.length !== values.length || present.some( ( value ) => !sameValue( value, present[ 0 ] ) );
    };
    return {
        id: conflict.id,
        key: conflict.key,
        item: conflict.item,
        revision: conflict.revision,
        fields: names.filter( differs ).map( ( name ) => ( { name: name,
            ...Object.fromEntries( SIDES.map( ( side ) => [ side, valueOn( side, name ) === undefined ? null : textOf( valueOn( side, name ) ) ] ) ) } ) )
    };
};

/**
 * One development version's open conflicts, as its screen shows them, oldest first: each item's key and the fields that differ among the
 * value before the approved change, after it, and in development now. `editable` is whether this person may settle them now: an editor of
 * the spec, and the version not under review.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {string} version The development version's ID.
 * @returns {Promise<{version: string, spec: string, editable: boolean, conflicts: Array<Object>}>} Each conflict as `conflictOf` gives it.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) for a person who reads no development version, or not this one's spec;
 *     `E_WEB_INVALID_REQUEST_BODY` 422 `studio.refused.no-version` with no version named, and 404 with it for one that is no development
 *     version.
 * @public
 */
module.exports.conflictsView = async ( db, session, version ) => {
    requireDevelopmentReader( session );
    if ( !isId( version ) ) {
        throw refuse( "studio.refused.no-version" );
    }
    const found = ( await listDevelopment( db ) ).find( ( one ) => one.version === version );
    if ( !found ) {
        throw refuse( "studio.refused.no-version", exceptions.httpCode.C_404 );
    }
    if ( !canSeeSpec( session, found.spec ) ) {
        throw forbidden();
    }
    const own = editorSpecsOf( session );
    return {
        version: found.version,
        spec: found.spec,
        editable: ( own === null || own.includes( found.spec ) ) && !underReview( found.release ),
        conflicts: ( await listConflicts( db, found.version ) ).map( module.exports.conflictOf )
    };
};

// The body of a choice, checked for the shape the screen sends and rebuilt from the fields it knows, so that nothing else reaches the data
// layer, whose shape errors are `TypeError`s that `refusalOf` leaves a 500 on purpose. The item and revision are those the conflict was shown
// with, `null` for both where development lacks the item; the data layer checks them against the item for the approved side, which writes over
// it. An item number is bounded as a revision is: both are int4 columns on PostgreSQL.
const choiceBody = ( params ) => {
    if ( !isObject( params ) || !hasOnly( params, [ "conflict", "choose", "item", "revision" ] ) || !isId( params.conflict ) || !isText( params.choose )
        || !( ( params.item === null && params.revision === null ) || ( isRevision( params.item ) && isRevision( params.revision ) ) ) ) {
        throw refuse( "studio.refused.bad-conflict-body" );
    }
    if ( !CHOICES.includes( params.choose ) ) {
        throw refuse( "studio.refused.conflict-choice" );
    }
    return { conflict: params.conflict, choose: params.choose, item: params.item, revision: params.revision };
};

// The answer to a choice refused as stale: the conflict as it is now, with its item's data and revision now, so that the screen shows it in place
// of the one the choice was made on; or, settled meanwhile, its ID and `gone`, since there is nothing left to show.
const staleRefusal = async ( db, found ) => {
    const now = ( await listConflicts( db, found.version ) ).find( ( one ) => one.id === found.id );
    return refuse( "studio.refused.stale", exceptions.httpCode.C_409, now ? { conflict: module.exports.conflictOf( now ) } : { conflict: found.id, gone: true } );
};

/**
 * Settles a conflict by the side an editor keeps, as the person: the approved side ("upstream"), applied as an edit of the development
 * item, or their own ("current"), which changes nothing; the data layer records who chose either way.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} store The portal's file store, where the blueprint catalogue an edit is checked against is.
 * @param {Object} session The requesting session.
 * @param {{conflict: string, choose: string, item: (number|null), revision: (number|null)}} params The conflict's ID, the side kept, and the
 *     number and revision its item was shown with.
 * @returns {Promise<void>}
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session edits the conflict's spec; 422 `studio.refused.bad-conflict-body`
 *     for a body of another shape, `studio.refused.conflict-choice` for a choice that is none, `studio.refused.conflict-combined` for
 *     "combined", and `studio.refused.conflict-settled` for a conflict that is none or was settled; 409 `studio.refused.stale` when the item
 *     changed since it was shown, whose `data.conflict` is the conflict as it is now, or its ID with `gone`.
 * @public
 */
module.exports.settleConflict = async ( db, store, session, params ) => {
    requireEditor( session );
    const { conflict, choose, item, revision } = choiceBody( params );
    const found = await findConflict( db, conflict );
    if ( found === null ) {
        throw refuse( "studio.refused.conflict-settled" );
    }
    // Before anything else is said of it: a conflict on another's spec is not this person's to settle, whatever the choice.
    requireSpecOf( session, found.spec );
    try {
        await resolveConflict( db, store, conflict, { choose: choose, item: item, revision: revision, actor: actorOf( session ), now: new Date() } );
    } catch ( error ) {
        throw error instanceof EditConflictError ? await staleRefusal( db, found ) : refusalOf( error );
    }
};
