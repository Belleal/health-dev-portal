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
 * How the studio names a refusal (plan 9a, extended in plan 9b): every error an editor's action can meet reaches the
 * client as a label key under `studio.refused`, with a status that says what kind of refusal it is.
 */

const { describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const fs = require( "node:fs" );
const path = require( "node:path" );
const exceptions = require( "@ti-engine/core/exceptions" );
const { StaleEntryError } = require( "@health-dev-portal/data/changelog" );
const { UploadSpecError } = require( "@health-dev-portal/data/development" );
const { EditConflictError } = require( "@health-dev-portal/data/editing" );
const { SubmissionRefusedError, WithdrawalChangedError } = require( "@health-dev-portal/data/releases" );
const { FrozenVersionError, UnderReviewError } = require( "@health-dev-portal/data/versions" );
const { REFUSAL, UploadRefusedError } = require( "@health-dev-portal/importer/upload" );
const catalogue = require( "../../studio/labels.json" );
const { SUBMISSION_RULES, UPLOAD_SPEC_REASONS, refusalOf } = require( "#studio/refusals" );

const RULES = [ "stage", "released", "spec", "blocking", "conflict", "open", "nothing", "past" ];
const SPEC_REASONS = [ "unknown", "kind", "nomenclatures", "blocked" ];

const keyOf = ( refusal ) => refusal.data.details;
const leafOf = ( key ) => key.split( "." ).reduce( ( node, part ) => ( node ? node[ part ] : undefined ), catalogue );

describe( "The studio's refusals", () => {

    it( "each lifecycle error reaches the client as its label key, never as a 500", () => {
        const table = [
            [ new UnderReviewError( "v1" ), "studio.refused.under-review", 422 ],
            [ new FrozenVersionError( "v1" ), "studio.refused.frozen", 422 ],
            [ new StaleEntryError( "e1", 2 ), "studio.refused.stale", 409 ],
            [ new EditConflictError( "v1", 3, 2 ), "studio.refused.stale", 409 ],
            [ new WithdrawalChangedError( "v1", "release" ), "studio.refused.withdraw-changed", 409 ],
            [ new WithdrawalChangedError( "v1", "abandons" ), "studio.refused.withdraw-changed", 409 ],
            ...Object.values( REFUSAL ).map( ( reason ) => [ new UploadRefusedError( reason ), `studio.refused.upload.${ reason }`, 422 ] ),
            ...SPEC_REASONS.map( ( reason ) => [ new UploadSpecError( reason, "CL009" ), `studio.refused.upload.${ reason }`, 422 ] ),
            ...RULES.map( ( rule ) => [ new SubmissionRefusedError( [ { version: "v1", rule: rule, message: "No." } ] ), `studio.refused.submit.${ rule }`, 422 ] )
        ];
        for ( const [ error, key, status ] of table ) {
            const refusal = refusalOf( error );
            assert.notEqual( refusal, error, error.name );
            assert.equal( refusal.httpCode, status, `${ error.name } ${ key }` );
            assert.equal( keyOf( refusal ), key, error.name );
            assert.equal( refusal.code, exceptions.exceptionCode.E_WEB_INVALID_REQUEST_BODY );
        }
    } );

    it( "a refused submission names the first rule, and lists every version and rule", () => {
        const reasons = [ { version: "v1", rule: "blocking", message: "One." }, { version: "v2", rule: "conflict", message: "Two." }, { version: "v3", rule: "blocking", message: "Three." } ];
        const refusal = refusalOf( new SubmissionRefusedError( reasons ) );
        assert.equal( keyOf( refusal ), "studio.refused.submit.blocking" );
        // The framework copies `data` into null-prototype objects, which `deepEqual` tells from plain ones.
        assert.deepEqual( JSON.parse( JSON.stringify( refusal.data.reasons ) ), [ { version: "v1", rule: "blocking" }, { version: "v2", rule: "conflict" }, { version: "v3", rule: "blocking" } ] );
        assert.equal( refusal.httpCode, 422 );
    } );

    it( "names the lifecycle's own sentences, whichever of TypeError and RangeError raises them", () => {
        const table = [
            [ TypeError, "The spec CL009 already has a development version.", "studio.refused.development-exists" ],
            [ RangeError, "The spec CL009 has no version with content to start from.", "studio.refused.development-no-source" ],
            [ TypeError, "A release holds one version or more.", "studio.refused.release-empty" ],
            [ TypeError, "Release r1 was abandoned.", "studio.refused.release-abandoned" ],
            [ TypeError, "Release r1 was abandoned already.", "studio.refused.release-abandoned" ],
            [ TypeError, "Release r1 has reached production, and is not abandoned.", "studio.refused.release-reached-production" ],
            [ TypeError, "Release r1 has nothing in implementation or testing to abandon; return it instead.", "studio.refused.release-nothing-to-abandon" ],
            [ TypeError, "Version v1 is not a development version in a release.", "studio.refused.version-not-in-release" ],
            [ RangeError, "There is no release r1.", "studio.refused.no-release" ],
            [ RangeError, "There is no version v1.", "studio.refused.no-version" ],
            [ RangeError, "There is no changelog entry e1.", "studio.refused.no-entry" ],
            [ TypeError, "\"odd\" is not a change category: added, changed are.", "studio.refused.change-category" ],
            [ TypeError, "Entry e1 is corrected twice in one save.", "studio.refused.entry-twice" ],
            [ TypeError, "The correction of entry e1 changes nothing.", "studio.refused.entry-unchanged" ],
            [ RangeError, "Changelog entry e1 is not in version v1.", "studio.refused.entry-elsewhere" ],
            [ TypeError, "Version v1 is in production: only a version in development or implementation is edited (design record §7.4).", "studio.refused.version-not-editable" ],
            [ TypeError, "Version v1 has no content to edit.", "studio.refused.version-no-content" ],
            [ TypeError, "A column is not inserted while the list has entries: each entry's values follow the columns by place.", "studio.refused.column-with-entries" ],
            [ TypeError, "A rule is not moved in a code-list version.", "studio.refused.item-not-editable" ],
            [ TypeError, "A field goes at the top, under no item.", "studio.refused.item-parent" ],
            [ TypeError, "A field goes under a message or group, and item 4 is none.", "studio.refused.item-parent" ],
            [ TypeError, "Item 4 cannot go under itself.", "studio.refused.item-under-itself" ],
            [ RangeError, "Position 9 is not between 0 and 3.", "studio.refused.position-outside" ],
            [ RangeError, "Item 4 was removed by an earlier edit of the same batch.", "studio.refused.item-removed-earlier" ],
            [ TypeError, "Combining the two sides of a conflict waits for the editing screens (plan 10): choose upstream or current.", "studio.refused.conflict-combined" ],
            [ TypeError, "\"both\" is not a choice: upstream and current are.", "studio.refused.conflict-choice" ],
            [ RangeError, "There is no conflict c1.", "studio.refused.conflict-settled" ],
            [ TypeError, "msg/field has no place in the development version to go back to.", "studio.refused.conflict-no-place" ]
        ];
        for ( const [ type, sentence, key ] of table ) {
            const refusal = refusalOf( new type( sentence ) );
            assert.equal( keyOf( refusal ), key, sentence );
            assert.equal( refusal.httpCode, 422, sentence );
        }
    } );

    it( "returns a TypeError it does not know as it is, so a programming bug stays a 500", () => {
        const bug = new TypeError( "Cannot read properties of undefined (reading 'versions')" );
        assert.equal( refusalOf( bug ), bug );
        const plain = new Error( "The release changed while it was written, 3 times over." );
        assert.equal( refusalOf( plain ), plain );
    } );

    it( "keeps 9a's handling of a RangeError it does not know, and of one with a reason", () => {
        assert.equal( keyOf( refusalOf( new RangeError( "something new" ) ) ), "something new" );
        assert.equal( keyOf( refusalOf( new RangeError( "x is not a role" ) ) ), "studio.refused.unknown-role" );
        assert.equal( keyOf( refusalOf( Object.assign( new RangeError( "x" ), { reason: "studio.refused.time-skipped" } ) ) ), "studio.refused.time-skipped" );
    } );

    it( "every refusal key the code raises has bg and en text", () => {
        // The keys a table builds are not in the source as one literal; they are listed here from what the data layer and the importer can raise.
        const keys = new Set( [
            ...RULES.map( ( rule ) => `studio.refused.submit.${ rule }` ),
            ...[ ...Object.values( REFUSAL ), ...SPEC_REASONS ].map( ( reason ) => `studio.refused.upload.${ reason }` ),
            "studio.refused.under-review", "studio.refused.frozen", "studio.refused.stale"
        ] );
        const directory = path.join( __dirname, "..", "..", "studio" );
        for ( const name of fs.readdirSync( directory ).filter( ( file ) => file.endsWith( ".js" ) ) ) {
            for ( const match of fs.readFileSync( path.join( directory, name ), "utf8" ).matchAll( /"(studio\.refused\.[\w.-]+)"/g ) ) {
                keys.add( match[ 1 ] );
            }
        }
        assert.ok( keys.size >= 50, "the sweep found the refusals" );
        for ( const key of keys ) {
            const leaf = leafOf( key );
            assert.ok( leaf, key );
            for ( const language of [ "bg", "en" ] ) {
                assert.ok( typeof leaf[ language ] === "string" && leaf[ language ].trim() !== "", `${ key } (${ language })` );
            }
        }
    } );

    it( "knows every rule and reason the data layer and the importer can raise", () => {
        assert.deepEqual( [ ...SUBMISSION_RULES ].sort(), [ ...RULES ].sort() );
        assert.deepEqual( [ ...UPLOAD_SPEC_REASONS ].sort(), [ ...SPEC_REASONS ].sort() );
    } );
} );
