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
 * The studio's roles (plan 9a): how a person's grants become the roles of their session, and who counts as an admin.
 */

const { describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const exceptions = require( "@ti-engine/core/exceptions" );
const { ADMIN_ROLES, SESSION_ROLE, STAFF_ROLES, canSeeRelease, canSeeSpec, editorSpecsOf, editsRelease, isEditor, isStudioAdmin, requireEditor, requireReleaseOf, requireSpecOf,
    sessionRolesOf } = require( "#studio/roles" );

// The synthetic identities of plan 9a's tests (test/support/staff.js), as the session holds them once their grants are read.
const IDENTITIES = Object.freeze( {
    nobody: [],
    reader: [ { role: "reader", spec: "*" } ],
    approver: [ { role: "approver", spec: "*" } ],
    editor: [ { role: "editor", spec: "*" } ],
    "editor-cl009": [ { role: "editor", spec: "CL009" } ],
    admin: [ { role: "admin", spec: "*" } ]
} );
const sessionOf = ( name ) => {
    const { roles, editorSpecs } = sessionRolesOf( IDENTITIES[ name ] );
    return { user: { roles: roles }, studio: { key: `local:${ name }`, editorSpecs: editorSpecs } };
};
const configAdmin = { user: { roles: [ "admin" ] }, studio: { key: "local:config-admin", editorSpecs: [] } };
const release = ( ...specs ) => ( { id: "r1", versions: specs.map( ( spec ) => ( { id: `${ spec }-1`, spec: spec } ) ) } );
// A 403 `E_SEC_UNAUTHORIZED_ACCESS`, nothing weaker: a 422 here would tell the person what they may not see.
const refused = ( work ) => assert.throws( work, ( error ) => error.code === exceptions.exceptionCode.E_SEC_UNAUTHORIZED_ACCESS && error.httpCode === 403 );

describe( "The studio's roles", () => {

    it( "turns grants into session roles and an editor's specs", () => {
        const table = [
            { grants: [], expected: { roles: [], editorSpecs: [] } },
            { grants: [ { role: "editor", spec: "*" } ], expected: { roles: [ "studio:editor" ], editorSpecs: null } },
            { grants: [ { role: "editor", spec: "CL009" }, { role: "editor", spec: "CL011" } ],
                expected: { roles: [ "studio:editor" ], editorSpecs: [ "CL009", "CL011" ] } },
            { grants: [ { role: "approver", spec: "*" }, { role: "reader", spec: "*" } ],
                expected: { roles: [ "studio:reader", "studio:approver" ], editorSpecs: [] } }
        ];
        for ( const { grants, expected } of table ) {
            assert.deepEqual( sessionRolesOf( grants ), expected, JSON.stringify( grants ) );
        }
    } );

    it( "names the session roles and keeps them frozen", () => {
        assert.deepEqual( { ...SESSION_ROLE }, { reader: "studio:reader", editor: "studio:editor", approver: "studio:approver", admin: "studio:admin" } );
        assert.ok( Object.isFrozen( SESSION_ROLE ) );
        assert.deepEqual( ADMIN_ROLES, [ "studio:admin", "admin" ] );
        assert.ok( STAFF_ROLES.includes( "admin" ) && STAFF_ROLES.includes( "studio:reader" ) );
    } );

    it( "counts the configuration's admin as a studio admin", () => {
        assert.equal( isStudioAdmin( [ "admin" ] ), true );
        assert.equal( isStudioAdmin( [ "studio:admin" ] ), true );
        assert.equal( isStudioAdmin( [ "studio:editor" ] ), false );
        assert.equal( isStudioAdmin( [] ), false );
    } );

    it( "knows an editor, and the specs an editor may act on", () => {
        const table = {
            nobody: { editor: false, specs: [] }, reader: { editor: false, specs: [] }, approver: { editor: false, specs: [] },
            admin: { editor: false, specs: [] }, editor: { editor: true, specs: null }, "editor-cl009": { editor: true, specs: [ "CL009" ] }
        };
        for ( const [ name, expected ] of Object.entries( table ) ) {
            const session = sessionOf( name );
            assert.equal( isEditor( session.user.roles ), expected.editor, name );
            assert.deepEqual( editorSpecsOf( session ), expected.specs, name );
        }
        assert.equal( isEditor( configAdmin.user.roles ), false );
        assert.deepEqual( editorSpecsOf( configAdmin ), [] );
        assert.deepEqual( editorSpecsOf( null ), [] );
        assert.deepEqual( editorSpecsOf( { user: { roles: [ "studio:editor" ] } } ), [], "a session whose specs were never read holds none" );
    } );

    it( "editorSpecs without studio:editor grants nothing", () => {
        // The specs are not trusted without the role, whatever cleared it: a session that still holds them, and no longer the role, grants
        // nothing by them.
        for ( const specs of [ null, [ "CL009" ] ] ) {
            const session = { user: { roles: [ "studio:reader" ] }, studio: { key: "local:ana", editorSpecs: specs } };
            assert.deepEqual( editorSpecsOf( session ), [] );
            refused( () => requireEditor( session ) );
            refused( () => requireSpecOf( session, "CL009" ) );
            refused( () => requireReleaseOf( session, release( "CL009" ) ) );
            const cleared = { user: { roles: [] }, studio: { key: "local:ana", editorSpecs: specs } };
            refused( () => requireEditor( cleared ) );
            refused( () => requireSpecOf( cleared, "CL009" ) );
        }
    } );

    it( "requires an editor, and an editor's own spec", () => {
        requireEditor( sessionOf( "editor" ) );
        requireEditor( sessionOf( "editor-cl009" ) );
        for ( const name of [ "nobody", "reader", "approver", "admin" ] ) {
            refused( () => requireEditor( sessionOf( name ) ) );
            refused( () => requireSpecOf( sessionOf( name ), "CL009" ) );
        }
        refused( () => requireEditor( configAdmin ) );
        refused( () => requireEditor( null ) );
        requireSpecOf( sessionOf( "editor" ), "CL009" );
        requireSpecOf( sessionOf( "editor" ), "CL011" );
        requireSpecOf( sessionOf( "editor-cl009" ), "CL009" );
        refused( () => requireSpecOf( sessionOf( "editor-cl009" ), "CL011" ) );
        refused( () => requireSpecOf( sessionOf( "editor-cl009" ), "e-Prescription" ) );
    } );

    it( "a limited editor cannot act on a release that also holds another's spec", () => {
        const limited = sessionOf( "editor-cl009" );
        requireReleaseOf( limited, release( "CL009" ) );
        refused( () => requireReleaseOf( limited, release( "CL009", "e-Prescription" ) ) );
        refused( () => requireReleaseOf( limited, release( "e-Prescription" ) ) );
        refused( () => requireReleaseOf( limited, release() ) );
        requireReleaseOf( sessionOf( "editor" ), release( "CL009", "e-Prescription" ) );
        for ( const name of [ "nobody", "reader", "approver", "admin" ] ) {
            refused( () => requireReleaseOf( sessionOf( name ), release( "CL009" ) ) );
        }
    } );

    it( "shows a release or a spec to whoever reads it, and a limited editor only their own", () => {
        const mixed = release( "CL009", "e-Prescription" );
        const own = release( "CL009" );
        const table = {
            nobody: { mixed: false, own: false, cl009: false, other: false },
            reader: { mixed: true, own: true, cl009: true, other: true },
            approver: { mixed: true, own: true, cl009: true, other: true },
            editor: { mixed: true, own: true, cl009: true, other: true },
            "editor-cl009": { mixed: false, own: true, cl009: true, other: false }
        };
        for ( const [ name, expected ] of Object.entries( table ) ) {
            const session = sessionOf( name );
            assert.equal( canSeeRelease( session, mixed ), expected.mixed, `${ name } mixed` );
            assert.equal( canSeeRelease( session, own ), expected.own, `${ name } own` );
            assert.equal( canSeeSpec( session, "CL009" ), expected.cl009, `${ name } CL009` );
            assert.equal( canSeeSpec( session, "e-Prescription" ), expected.other, `${ name } e-Prescription` );
        }
        assert.equal( canSeeRelease( null, own ), false );
        // A reader who is also a limited editor reads everything: the limit is on acting, not on reading.
        const both = { user: { roles: [ "studio:reader", "studio:editor" ] }, studio: { key: "local:ana", editorSpecs: [ "CL009" ] } };
        assert.equal( canSeeRelease( both, mixed ), true );
        refused( () => requireReleaseOf( both, mixed ) );
        // The specs without the role grant no sight.
        assert.equal( canSeeSpec( { user: { roles: [] }, studio: { key: "local:ana", editorSpecs: [ "CL009" ] } }, "CL009" ), false );
    } );

    // A withdrawal that empties a release abandons it, and then no spec in it shows it to be anyone's (plan 9b, Task 8).
    it( "shows a limited editor an empty release whose last round they submitted, and no other", () => {
        const limited = sessionOf( "editor-cl009" );
        assert.equal( canSeeRelease( limited, release(), { submittedBy: "local:editor-cl009" } ), true, "their own, emptied" );
        assert.equal( canSeeRelease( limited, release(), { submittedBy: "local:editor" } ), false, "another's, emptied" );
        assert.equal( canSeeRelease( limited, release() ), false, "no submitter known" );
        assert.equal( canSeeRelease( limited, release( "CL009", "e-Prescription" ), { submittedBy: "local:editor-cl009" } ), false, "theirs, but holding another's spec" );
        // The role is what counts, never the specs or the key left on the session.
        const unroled = { user: { roles: [] }, studio: { key: "local:editor-cl009", editorSpecs: [ "CL009" ] } };
        assert.equal( canSeeRelease( unroled, release(), { submittedBy: "local:editor-cl009" } ), false );
        const keyless = { user: { roles: [ "studio:editor" ] }, studio: { key: "", editorSpecs: [ "CL009" ] } };
        assert.equal( canSeeRelease( keyless, release(), { submittedBy: "" } ), false );
    } );

    it( "says whether a session acts on a release as its editor, as requireReleaseOf refuses", () => {
        const table = [
            [ "editor", release( "CL009", "e-Prescription" ), true ],
            [ "editor", release(), true ],
            [ "editor-cl009", release( "CL009" ), true ],
            [ "editor-cl009", release( "CL009", "e-Prescription" ), false ],
            [ "editor-cl009", release(), false ],
            [ "reader", release( "CL009" ), false ],
            [ "approver", release( "CL009" ), false ],
            [ "admin", release( "CL009" ), false ],
            [ "nobody", release( "CL009" ), false ]
        ];
        for ( const [ name, one, expected ] of table ) {
            assert.equal( editsRelease( sessionOf( name ), one ), expected, `${ name } ${ one.versions.map( ( version ) => version.spec ).join( "+" ) }` );
            if ( expected ) {
                requireReleaseOf( sessionOf( name ), one );
            } else {
                refused( () => requireReleaseOf( sessionOf( name ), one ) );
            }
        }
        assert.equal( editsRelease( null, release( "CL009" ) ), false );
    } );
} );
