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
 * Who reaches the studio, against a real server on a copy of the seed (plan 9a): its sign-in screen at /studio/, its
 * addresses refused to anyone not signed in in whatever case they are written, every public page as anonymous and as
 * cacheable as it was with sign-in on, a person recorded at first sign-in, and the roles a session carries following the
 * person's grants from one request to the next; then the table of every view and service against every role, the editor's
 * round (plan 9b) included.
 */

const { after, before, describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
// First: it sets the environment ti-engine reads as it loads.
const { SEED, SEEDED, assertPublic, get, rawStatus, seedContent, startPortal } = require( "./support/server" );
const { elementOf, pagesToCheck } = require( "./support/pages" );
const { SUMMARY, conflicted, developing, returned, returnedRelease, withPortalData } = require( "./support/rounds" );
const { grant, signIn } = require( "./support/staff" );
const { listConflicts } = require( "@health-dev-portal/data/carry" );
const { loadEntries } = require( "@health-dev-portal/data/changelog" );
const { openDatabase } = require( "@health-dev-portal/data/database" );
const { readSetting } = require( "@health-dev-portal/data/files" );
const { TWO_PEOPLE } = require( "@health-dev-portal/data/review" );
const { addMaintenance } = require( "@health-dev-portal/data/status" );
const { EVERY_SPEC, ROLE, listPeople } = require( "@health-dev-portal/data/staff" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const paths = require( "#paths" );

const BRIEF = "public, max-age=60";
const GONE = "public, max-age=86400";
const FOREVER = "public, max-age=31536000, immutable";
const HTML = "text/html; charset=utf-8";
const ATOM = "application/atom+xml; charset=utf-8";
const SPEC = SEED.ePrescription.spec;

describe( "The studio's access", { skip: !SEEDED && "build the seed first: npm run fixtures:fetch, then npm test --workspace packages/portal" }, () => {

    let portal;
    before( async () => {
        portal = await startPortal();
    } );
    after( async () => {
        if ( portal ) {
            await portal.stop();
        }
    } );

    // A request as a browser or a script makes it, with a signed-in session's cookie when one is given.
    const ask = ( path, accept, session = null ) => fetch( `${ portal.url }${ path }`, { redirect: "manual",
        headers: { accept: accept, ...( session === null ? {} : { cookie: session.cookie } ) } } );
    const me = async ( session ) => {
        const response = await ask( "/me", "application/json", session );
        assert.equal( response.status, 200 );
        return ( await response.json() ).data.user;
    };
    const personOf = async ( username ) => {
        const db = await openDatabase( `sqlite:${ portal.database }` );
        try {
            return ( await listPeople( db ) ).find( ( one ) => one.key === `local:${ username }` );
        } finally {
            await db.close();
        }
    };
    // Every kind of page, with the status it answers: the accessibility test's list.
    const listedPages = async () => {
        const element = elementOf( ( await get( paths.message( "bg", SPEC, SEED.ePrescription.production, "P001" ) ) ).text );
        assert.ok( element, "P001's tree links to its elements" );
        return pagesToCheck( element );
    };

    it( "serves the sign-in screen at /studio/ and /studio, to an anonymous visitor", async () => {
        for ( const path of [ "/studio/", "/studio" ] ) {
            const response = await get( path );
            assert.equal( response.status, 200, path );
            assert.equal( response.headers.get( "content-type" ), HTML, path );
            assert.match( response.text, /<meta name="ti-home" content="\/studio\/"\/>/, path );
            // The shell holds no screen of its own: it asks for the first as soon as it loads (measured), and an
            // anonymous visitor's first is the sign-in, with its form.
            assert.match( response.text, /<ti-nested-frame-placeholder hx-get="\/app\/enter" hx-trigger="load"/, path );
        }
        const screen = await fetch( `${ portal.url }/app/enter`, { redirect: "manual", headers: { accept: "text/html", "hx-request": "true" } } );
        assert.equal( screen.status, 200 );
        assert.match( await screen.text(), /<form id="ti-login-form" action="\/login\/local" method="post"/ );
    } );

    it( "refuses a staff address to an anonymous visitor, in any case", async () => {
        for ( const path of [ "/app/profile", "/APP/profile", "/app/about", "/me", "/ME", "/Studio/not-found/x" ] ) {
            const page = await ask( path, "text/html" );
            assert.deepEqual( [ page.status, page.headers.get( "location" ), page.headers.get( "set-cookie" ) ], [ 303, "/studio/", null ], path );
            const data = await ask( path, "application/json" );
            assert.deepEqual( [ data.status, data.headers.get( "set-cookie" ) ], [ 401, null ], path );
        }
    } );

    it( "answers an address that only looks like a staff one as no studio route would", async () => {
        // The exemption's comment (bin/portal-server.js) says the first three reach no studio route, and the trailing slash is the
        // staff address itself, refused. Sent as written (`rawStatus`), as `fetch` resolves the dot-segment and the doubled slash
        // before sending. Measured: the pages' 404 for the three, 401 for the fourth; never a 2xx, which would be a studio answer
        // to a visitor who has not signed in.
        const expected = { "//app/profile": 404, "/%61pp/profile": 404, "/./app/profile": 404, "/app/profile/": 401 };
        for ( const [ address, status ] of Object.entries( expected ) ) {
            assert.equal( await rawStatus( address ), status, address );
        }
    } );

    it( "keeps every public page anonymous and cacheable with sign-in enabled", async () => {
        const pages = [
            ...( await listedPages() ).map( ( [ address, status ] ) => [ address, status, status === 410 ? GONE : BRIEF, HTML ] ),
            [ paths.specDownload( SPEC, SEED.ePrescription.production, "zip" ), 200, FOREVER, "application/zip" ],
            [ paths.feed( "bg", SPEC ), 200, BRIEF, ATOM ]
        ];
        for ( const [ address, status, cache, type ] of pages ) {
            const response = await get( address );
            assert.equal( response.status, status, address );
            assertPublic( response, cache, type );
        }
        // Signed in, the same pages answer as they did, with the session's cookie, and so kept out of shared caches.
        const session = await signIn( portal.url, "editor" );
        for ( const [ address, status ] of pages ) {
            const response = await ask( address, "text/html", session );
            assert.equal( response.status, status, address );
            assert.notEqual( response.headers.get( "set-cookie" ), null, address );
            assert.doesNotMatch( response.headers.get( "cache-control" ), /\bpublic\b/, address );
        }
    } );

    it( "records a person at first sign-in, with no role", async () => {
        const session = await signIn( portal.url, "nobody" );
        const person = await personOf( "nobody" );
        assert.ok( person, "the sign-in recorded them" );
        assert.deepEqual( [ person.name, person.configuredAdmin, person.grants ], [ "Test Nobody", false, [] ] );
        assert.deepEqual( ( await me( session ) ).roles, [] );
    } );

    it( "gives a role on the next request, and takes it away on the next", async () => {
        const session = await signIn( portal.url, "reader" );
        assert.deepEqual( ( await me( session ) ).roles, [] );
        await grant( portal.database, "reader", [ { role: ROLE.READER, spec: EVERY_SPEC } ] );
        assert.deepEqual( ( await me( session ) ).roles, [ "studio:reader" ] );
        await grant( portal.database, "reader", [] );
        assert.deepEqual( ( await me( session ) ).roles, [] );
    } );

    it( "gives the configuration's admin the framework's admin role, and records them as from configuration", async () => {
        const session = await signIn( portal.url, "config-admin" );
        assert.deepEqual( ( await me( session ) ).roles, [ "admin" ] );
        const person = await personOf( "config-admin" );
        assert.deepEqual( [ person.configuredAdmin, person.grants ], [ true, [] ] );
    } );

    it( "no public page names the studio", async () => {
        for ( const [ address ] of await listedPages() ) {
            const { text } = await get( address );
            assert.equal( text.includes( "/studio" ), false, address );
            assert.equal( text.includes( "/app/" ), false, address );
        }
    } );

    // The table (plan 9a, Task 7): every view and service the studio adds, against everyone who might ask. A cell is the
    // status the server answers over HTTP, never one a screen would hide; a refused cell must also have changed nothing,
    // and an allowed one must leave the data as it found it, so that no cell depends on another.
    describe( "the table of views and services against roles", () => {
        const ADMINS = [ "admin", "config-admin" ];
        const REFUSED = [ "nobody", "reader", "editor", "editor-cl009", "approver" ];
        const SERVICE_NAMES = [ "people-grants", "settings-save", "status-set", "maintenance-add", "maintenance-cancel" ];
        const TABLES = [ "staff_grant_changes", "status_updates", "maintenance_windows" ];
        const sessions = new Map();
        let atStart = null;

        const withDatabase = async ( work ) => {
            const db = await openDatabase( `sqlite:${ portal.database }` );
            try {
                return await work( db );
            } finally {
                await db.close();
            }
        };
        const idsOf = async ( db ) => {
            const ids = {};
            for ( const table of TABLES ) {
                ids[ table ] = ( await db.all( `SELECT id FROM ${ table } ORDER BY id` ) ).map( ( row ) => row.id );
            }
            return ids;
        };
        // Everything a studio service writes, so that "nothing changed" is one comparison.
        const snapshot = () => withDatabase( async ( db ) => JSON.stringify( [ await readSetting( db, TWO_PEOPLE ), await idsOf( db ),
            await db.all( "SELECT person_key, role, spec FROM staff_grants ORDER BY person_key, role, spec" ),
            await db.all( "SELECT id, cancelled_at FROM maintenance_windows ORDER BY id" ) ] ) );
        // What an allowed call added is taken away again. A setting and a person's grants are put back by the body the
        // cell sends, which is the value they already hold.
        const restore = ( baseline ) => withDatabase( async ( db ) => {
            const now = await idsOf( db );
            for ( const table of TABLES ) {
                for ( const id of now[ table ].filter( ( one ) => !baseline[ table ].includes( one ) ) ) {
                    await db.run( `DELETE FROM ${ table } WHERE id = ?`, [ id ] );
                }
            }
        } );
        const json = ( session ) => ( { accept: "application/json", ...( session === null ? {} : { cookie: session.cookie } ) } );
        const view = ( name, session ) => fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: json( session ) } );
        const screen = ( name, session ) => fetch( `${ portal.url }/app/${ name }`, { redirect: "manual",
            headers: { accept: "text/html", "hx-request": "true", ...( session === null ? {} : { cookie: session.cookie } ) } } );
        const service = ( name, session, body ) => fetch( `${ portal.url }/app/${ name }`, { method: "POST", redirect: "manual",
            headers: { ...json( session ), "content-type": "application/json", ...( session === null ? {} : { "x-xsrf-token": session.token, origin: portal.url } ) },
            body: JSON.stringify( body ) } );
        // An answer that refuses must carry no one's data: not a name, a key, an address, a setting or a screen.
        const assertBare = async ( response, message ) => {
            const text = await response.text();
            for ( const leaked of [ "Test ", "local:", "example.test", "selfApproval", "x-data" ] ) {
                assert.equal( text.includes( leaked ), false, `${ message }: the answer holds ${ leaked }` );
            }
        };
        // What each service is sent to be let through: a body it accepts that leaves the data as it was.
        const BODIES = {
            "people-grants": async () => ( { key: "local:nobody", grants: [] } ),
            // The value it holds now, read as an admin, since a refused role cannot read it.
            "settings-save": async () => ( { selfApproval: ( await ( await view( "settings", sessions.get( "admin" ) ) ).json() ).data.selfApproval } ),
            "status-set": async () => ( { environment: "test", state: "operational", messageBg: "Съобщение", messageEn: "Message" } ),
            "maintenance-add": async () => ( { environment: "test", startsAt: "2099-11-20T10:00", endsAt: "2099-11-20T11:30" } ),
            // A window to cancel, put in the database directly: the cell is about who may cancel, not who may add.
            "maintenance-cancel": async () => ( { id: await withDatabase( ( db ) => addMaintenance( db, { environment: "test", startsAt: new Date( "2099-11-20T08:00:00Z" ),
                endsAt: new Date( "2099-11-20T09:30:00Z" ), by: "access-table" } ) ) } )
        };

        before( async () => {
            for ( const username of [ ...REFUSED, ...ADMINS ] ) {
                sessions.set( username, await signIn( portal.url, username ) );
            }
            for ( const [ username, role ] of [ [ "reader", ROLE.READER ], [ "editor", ROLE.EDITOR ], [ "approver", ROLE.APPROVER ], [ "admin", ROLE.ADMIN ] ] ) {
                await grant( portal.database, username, [ { role: role, spec: EVERY_SPEC } ] );
            }
            // An editor of one spec alone: the editor's round (plan 9b) tells their own spec from another's.
            await grant( portal.database, "editor-cl009", [ { role: ROLE.EDITOR, spec: "CL009" } ] );
            atStart = await withDatabase( idsOf );
        } );

        // Measured, not assumed: a script's anonymous GET is a 401, a browser's is a 303 to the sign-in, htmx is told to go
        // there in a header on a 204, and a POST is refused by the CSRF check (403) before the protection runs, or by the
        // protection (401) once it has a token.
        it( "refuses every view and service to an anonymous caller, in the status the framework uses", async () => {
            const before = await snapshot();
            for ( const name of [ "studio-home", "people", "settings", "environment-status" ] ) {
                const data = await view( name, null );
                assert.equal( data.status, 401, `${ name }: JSON` );
                await assertBare( data, `${ name }: JSON` );
                const page = await fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: { accept: "text/html" } } );
                assert.deepEqual( [ page.status, page.headers.get( "location" ), page.headers.get( "set-cookie" ) ], [ 303, "/studio/", null ], `${ name }: page` );
                const fragment = await screen( name, null );
                assert.deepEqual( [ fragment.status, fragment.headers.get( "hx-redirect" ), await fragment.text() ], [ 204, "/studio/", "" ], `${ name }: htmx` );
            }
            for ( const name of SERVICE_NAMES ) {
                const bare = await service( name, null, {} );
                assert.equal( bare.status, 403, `${ name }: no token` );
                await assertBare( bare, `${ name }: no token` );
                // A token with no session: what a script that fetched /csrf-token would have.
                const first = await fetch( `${ portal.url }/csrf-token`, { redirect: "manual" } );
                const cookie = first.headers.getSetCookie().map( ( line ) => line.split( ";" )[ 0 ] ).join( "; " );
                const token = decodeURIComponent( /ti-xsrf-token=([^;]+)/.exec( cookie )[ 1 ] );
                const tokened = await service( name, { cookie: cookie, token: token }, {} );
                assert.equal( tokened.status, 401, `${ name }: a token, no session` );
                await assertBare( tokened, `${ name }: a token, no session` );
            }
            assert.equal( await snapshot(), before, "nothing changed" );
        } );

        // `config` is the framework's own view, open on purpose: it is how the shell learns whether anyone is signed in.
        it( "answers an anonymous `config` as the framework does, with no person in it", async () => {
            const response = await view( "config", null );
            assert.equal( response.status, 200 );
            const { data } = await response.json();
            assert.deepEqual( [ data.auth, data.studio ], [ { isAuthenticated: false }, { admin: false, editor: false, development: false } ] );
            assert.equal( JSON.stringify( data ).includes( "example.test" ), false );
        } );

        it( "serves `studio-home` and `config` to everyone signed in, and every other view only to an admin", async () => {
            for ( const username of [ ...REFUSED, ...ADMINS ] ) {
                const session = sessions.get( username );
                const admin = ADMINS.includes( username );
                for ( const name of [ "studio-home", "config" ] ) {
                    assert.equal( ( await view( name, session ) ).status, 200, `${ username }: ${ name }` );
                }
                // The landing's fragment is the framework's `dashboard`, which asks for the view `studio-home`.
                assert.equal( ( await screen( "dashboard", session ) ).status, 200, `${ username }: the landing as a screen` );
                for ( const name of [ "people", "settings", "environment-status" ] ) {
                    const data = await view( name, session );
                    const fragment = await screen( name, session );
                    assert.equal( data.status, admin ? 200 : 403, `${ username }: ${ name }` );
                    assert.equal( fragment.status, admin ? 200 : 403, `${ username }: ${ name } as a screen` );
                    if ( !admin ) {
                        await assertBare( data, `${ username }: ${ name }` );
                        await assertBare( fragment, `${ username }: ${ name } as a screen` );
                    }
                }
            }
        } );

        for ( const name of SERVICE_NAMES ) {
            it( `${ name }: every role that is not an admin is refused and changes nothing, and an admin is let through`, async () => {
                for ( const username of REFUSED ) {
                    const session = sessions.get( username );
                    const baseline = await withDatabase( idsOf );
                    const sent = await BODIES[ name ]( session );
                    const before = await snapshot();
                    const response = await service( name, session, sent );
                    assert.equal( response.status, 403, username );
                    await assertBare( response, username );
                    assert.equal( await snapshot(), before, `${ username }: nothing changed` );
                    await restore( baseline );
                }
                for ( const username of ADMINS ) {
                    const session = sessions.get( username );
                    const baseline = await withDatabase( idsOf );
                    const response = await service( name, session, await BODIES[ name ]( session ) );
                    assert.equal( response.status, 200, `${ username }: ${ await response.clone().text() }` );
                    await restore( baseline );
                }
            } );
        }

        it( "leaves the data as it found it, after every cell above", async () => {
            assert.deepEqual( await withDatabase( idsOf ), atStart );
        } );

        // The editor's round (plan 9b, Task 10): every view, screen and service 9b added, against everyone who might ask, and the editor of
        // CL009 once on their own spec and once on another's. A refused cell is the status the server answers over HTTP, with nothing of
        // anyone's in the answer, and the data as it was by a snapshot of everything an editor's write touches. An allowed cell is let
        // through, which is all it asserts: what the call then does is its feature's test. Every refused cell sends what the allowed one
        // sends, so that only the guard stands between it and a write.
        //
        // A submission, a round and a withdrawal cannot be taken back, as the admin cells above are, and the editor of CL009 has one
        // development version to act on. So that version moves through the round in the order of the cells, as the lifecycle moves it:
        // conflicted, its conflict kept, corrected, uploaded into, submitted, returned and resubmitted, returned and withdrawn. Each cell that
        // moves it says the state it starts from, and checks it.
        describe( "the editor's round against roles (plan 9b)", () => {
            // Refused every service of the round by the editor role itself, before any spec is looked at.
            const NOT_EDITORS = [ "nobody", "reader", "approver", "admin", "config-admin" ];
            // Refused every view of the round: nobody, a studio admin with no other role, and the configuration's admin.
            const NOT_READERS = [ "nobody", "admin", "config-admin" ];
            const READERS = [ "reader", "editor", "editor-cl009", "approver" ];
            const SERVICES = [ "changelog-save", "conflict-resolve", "release-submit", "release-resubmit", "version-withdraw" ];
            // `own` is CL009, the limited editor's spec, and `other` CL030, another's: each a development version with a conflict an
            // approved change caused, and the release that approved it.
            const fixtures = {};
            let corrections = 0;

            const data = ( work ) => withPortalData( portal, work );
            // Everything an editor's write touches: each version's content and release, its anomalies, the edit log, the changelog, the
            // conflicts with what each holds, and the releases with their rounds and events. A conflict by its ID alone, and no anomaly, let a
            // refused request that rewrote either pass as having written nothing (CodeRabbit on PR 11).
            const snapshot = () => data( async ( db ) => JSON.stringify( [
                await db.all( "SELECT id, stage, content_hash, release_id FROM versions ORDER BY id" ),
                await db.all( "SELECT version_id, anomaly_no, item_no, type, level, message, details FROM anomalies ORDER BY version_id, anomaly_no" ),
                await db.all( "SELECT version_id, edit_no FROM edit_log ORDER BY version_id, edit_no" ),
                await db.all( "SELECT id, revision, category, text_bg, text_en, dropped FROM changelog_entries ORDER BY id" ),
                await db.all( "SELECT id, version_id, item_key, base_data, upstream_data, current_data, created_at FROM conflicts ORDER BY id" ),
                await db.all( "SELECT id, status FROM releases ORDER BY id" ),
                await db.all( "SELECT id, round_no, decision FROM rounds ORDER BY id" ),
                await db.all( "SELECT round_id, version_id FROM round_versions ORDER BY round_id, version_id" ),
                await db.all( "SELECT id FROM release_events ORDER BY id" )
            ] ) );
            // A file sent as the Upload screen sends it: its bytes, its name percent-encoded, and the session's token.
            const upload = ( spec, step, session, body ) => fetch( `${ portal.url }/app/upload/${ spec }?step=${ step }`, { method: "POST", redirect: "manual",
                headers: { accept: "application/json", "content-type": "application/octet-stream", "x-upload-name": encodeURIComponent( `${ spec }.csv` ),
                    ...( session === null ? {} : { cookie: session.cookie, "x-xsrf-token": session.token, origin: portal.url } ) }, body: body } );
            // Nothing of the round in a refusal either: no spec, no change's text and no release's summary.
            const assertEmpty = async ( response, message ) => {
                const text = await response.clone().text();
                for ( const leaked of [ "CL0", "ynthetic", "Синтетич" ] ) {
                    assert.equal( text.includes( leaked ), false, `${ message }: the answer holds ${ leaked }` );
                }
                await assertBare( response, message );
            };
            const refused = async ( message, send, status = 403 ) => {
                const before = await snapshot();
                const response = await send();
                assert.equal( response.status, status, `${ message }: ${ await response.clone().text() }` );
                await assertEmpty( response, message );
                assert.equal( await snapshot(), before, `${ message }: nothing changed` );
            };
            const allowed = async ( message, send ) => {
                const response = await send();
                assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
                return response;
            };
            const dataOf = async ( response ) => ( await response.json() ).data;
            const as = ( username ) => sessions.get( username );

            before( async () => {
                fixtures.own = await data( ( db, store ) => conflicted( db, store, "CL009" ) );
                fixtures.other = await data( ( db, store ) => conflicted( db, store, "CL030" ) );
            } );

            it( "refuses every view, screen and service of the round to an anonymous caller, in the status the framework uses", async () => {
                const before = await snapshot();
                for ( const name of [ "upload-specs", "development", "development-version?spec=CL009", `conflicts?version=${ fixtures.own.version }`, "releases",
                    `release?id=${ fixtures.own.release }` ] ) {
                    const answer = await view( name, null );
                    assert.equal( answer.status, 401, `${ name }: JSON` );
                    await assertEmpty( answer, `${ name }: JSON` );
                }
                for ( const name of [ "upload", "development", "releases", `release?id=${ fixtures.own.release }` ] ) {
                    const page = await fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: { accept: "text/html" } } );
                    assert.deepEqual( [ page.status, page.headers.get( "location" ), page.headers.get( "set-cookie" ) ], [ 303, "/studio/", null ], `${ name }: page` );
                    const fragment = await screen( name, null );
                    assert.deepEqual( [ fragment.status, fragment.headers.get( "hx-redirect" ), await fragment.text() ], [ 204, "/studio/", "" ], `${ name }: htmx` );
                }
                // A token with no session: what a script that fetched /csrf-token would have.
                const first = await fetch( `${ portal.url }/csrf-token`, { redirect: "manual" } );
                const cookie = first.headers.getSetCookie().map( ( line ) => line.split( ";" )[ 0 ] ).join( "; " );
                const tokened = { cookie: cookie, token: decodeURIComponent( /ti-xsrf-token=([^;]+)/.exec( cookie )[ 1 ] ) };
                const sends = [ ...SERVICES.map( ( name ) => [ name, ( session ) => service( name, session, {} ) ] ),
                    ...[ "check", "load" ].map( ( step ) => [ `upload, ${ step }`, ( session ) => upload( "CL009", step, session, Buffer.from( "Код;Описание\r\n" ) ) ] ) ];
                for ( const [ name, send ] of sends ) {
                    const bare = await send( null );
                    assert.equal( bare.status, 403, `${ name }: no token` );
                    await assertEmpty( bare, `${ name }: no token` );
                    const anonymous = await send( tokened );
                    assert.equal( anonymous.status, 401, `${ name }: a token, no session` );
                    await assertEmpty( anonymous, `${ name }: a token, no session` );
                }
                assert.equal( await snapshot(), before, "nothing changed" );
            } );

            it( "upload-specs and the Upload screen are an editor's, and the editor of CL009 is offered CL009 alone", async () => {
                for ( const username of NOT_EDITORS ) {
                    await refused( `${ username }: upload-specs`, () => view( "upload-specs", as( username ) ) );
                    await refused( `${ username }: the Upload screen`, () => screen( "upload", as( username ) ) );
                }
                const offered = {};
                for ( const username of [ "editor", "editor-cl009" ] ) {
                    await allowed( `${ username }: the Upload screen`, () => screen( "upload", as( username ) ) );
                    offered[ username ] = ( await dataOf( await allowed( `${ username }: upload-specs`, () => view( "upload-specs", as( username ) ) ) ) ).specs.map( ( one ) => one.id );
                }
                assert.ok( offered.editor.includes( "CL009" ) && offered.editor.includes( "CL030" ) );
                assert.deepEqual( offered[ "editor-cl009" ], [ "CL009" ] );
            } );

            it( "development and its screen are a reader's, an editor's and an approver's, and the editor of CL009 sees CL009's alone", async () => {
                for ( const username of NOT_READERS ) {
                    await refused( `${ username }: development`, () => view( "development", as( username ) ) );
                    await refused( `${ username }: the Development screen`, () => screen( "development", as( username ) ) );
                }
                const listed = {};
                for ( const username of READERS ) {
                    await allowed( `${ username }: the Development screen`, () => screen( "development", as( username ) ) );
                    listed[ username ] = ( await dataOf( await allowed( `${ username }: development`, () => view( "development", as( username ) ) ) ) ).versions.map( ( one ) => one.spec );
                }
                assert.ok( listed.reader.includes( "CL009" ) && listed.reader.includes( "CL030" ) );
                assert.deepEqual( listed[ "editor-cl009" ], [ "CL009" ] );
            } );

            it( "development-version is a reader's, an editor's and an approver's, and the editor of CL009's on CL009 alone", async () => {
                const ask = ( spec, username ) => view( `development-version?spec=${ spec }`, as( username ) );
                for ( const username of NOT_READERS ) {
                    await refused( `${ username }: CL030`, () => ask( "CL030", username ) );
                }
                await refused( "editor-cl009: another's spec", () => ask( "CL030", "editor-cl009" ) );
                for ( const username of [ "reader", "editor", "approver" ] ) {
                    await allowed( `${ username }: CL030`, () => ask( "CL030", username ) );
                }
                await allowed( "editor-cl009: their own spec", () => ask( "CL009", "editor-cl009" ) );
            } );

            it( "conflicts are a reader's, an editor's and an approver's to read, and the editor of CL009's on CL009 alone", async () => {
                const ask = ( version, username ) => view( `conflicts?version=${ encodeURIComponent( version ) }`, as( username ) );
                for ( const username of NOT_READERS ) {
                    await refused( `${ username }: CL030's`, () => ask( fixtures.other.version, username ) );
                }
                await refused( "editor-cl009: another's spec", () => ask( fixtures.other.version, "editor-cl009" ) );
                for ( const username of [ "reader", "editor", "approver" ] ) {
                    await allowed( `${ username }: CL030's`, () => ask( fixtures.other.version, username ) );
                }
                await allowed( "editor-cl009: their own spec", () => ask( fixtures.own.version, "editor-cl009" ) );
            } );

            it( "releases and the Releases screen are a reader's, an editor's and an approver's, and the editor of CL009 sees CL009's alone", async () => {
                for ( const username of NOT_READERS ) {
                    await refused( `${ username }: releases`, () => view( "releases", as( username ) ) );
                    await refused( `${ username }: the Releases screen`, () => screen( "releases", as( username ) ) );
                }
                const listed = {};
                for ( const username of READERS ) {
                    await allowed( `${ username }: the Releases screen`, () => screen( "releases", as( username ) ) );
                    listed[ username ] = ( await dataOf( await allowed( `${ username }: releases`, () => view( "releases", as( username ) ) ) ) ).releases;
                }
                assert.ok( [ fixtures.own.release, fixtures.other.release ].every( ( id ) => listed.reader.some( ( one ) => one.id === id ) ) );
                assert.ok( listed[ "editor-cl009" ].some( ( one ) => one.id === fixtures.own.release ), "their own release" );
                assert.ok( listed[ "editor-cl009" ].every( ( one ) => one.versions.every( ( version ) => version.spec === "CL009" ) ), "no release that holds another's spec" );
            } );

            it( "a release and its screen are a reader's, an editor's and an approver's, and the editor of CL009's for a release of CL009 alone", async () => {
                const ask = ( id, username ) => view( `release?id=${ encodeURIComponent( id ) }`, as( username ) );
                for ( const username of NOT_READERS ) {
                    await refused( `${ username }: CL030's release`, () => ask( fixtures.other.release, username ) );
                    await refused( `${ username }: the release screen`, () => screen( `release?id=${ fixtures.other.release }`, as( username ) ) );
                }
                await refused( "editor-cl009: a release of another's spec", () => ask( fixtures.other.release, "editor-cl009" ) );
                for ( const username of [ "reader", "editor", "approver" ] ) {
                    await allowed( `${ username }: CL030's release`, () => ask( fixtures.other.release, username ) );
                }
                await allowed( "editor-cl009: a release of their own spec", () => ask( fixtures.own.release, "editor-cl009" ) );
                for ( const username of READERS ) {
                    await allowed( `${ username }: the release screen`, () => screen( `release?id=${ fixtures.own.release }`, as( username ) ) );
                }
            } );

            // CL009's development version starts here with the conflict `conflicted` left it, and leaves with it kept.
            it( "conflict-resolve is an editor's of the conflict's spec: the editor of CL009 settles CL009's alone, and every other is refused", async () => {
                const choice = async ( version ) => {
                    const [ one ] = await data( ( db ) => listConflicts( db, version ) );
                    assert.ok( one, `${ version } has a conflict left to settle` );
                    return { conflict: one.id, choose: "current", item: one.item, revision: one.revision };
                };
                for ( const username of [ ...NOT_EDITORS, "editor-cl009" ] ) {
                    const body = await choice( fixtures.other.version );
                    await refused( `${ username }: CL030's conflict`, () => service( "conflict-resolve", as( username ), body ) );
                }
                await allowed( "editor: CL030's conflict", async () => service( "conflict-resolve", as( "editor" ), await choice( fixtures.other.version ) ) );
                await allowed( "editor-cl009: CL009's conflict", async () => service( "conflict-resolve", as( "editor-cl009" ), await choice( fixtures.own.version ) ) );
            } );

            it( "changelog-save is an editor's of the version's spec: the editor of CL009 corrects CL009's alone, and every other is refused", async () => {
                // An entry's English text, against the revision it has now.
                const correction = async ( version ) => {
                    const [ entry ] = await data( ( db ) => loadEntries( db, version ) );
                    corrections += 1;
                    return { version: version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: `A correction by the access table, ${ corrections }` } ] };
                };
                for ( const username of [ ...NOT_EDITORS, "editor-cl009" ] ) {
                    const body = await correction( fixtures.other.version );
                    await refused( `${ username }: CL030's changelog`, () => service( "changelog-save", as( username ), body ) );
                }
                await allowed( "editor: CL030's changelog", async () => service( "changelog-save", as( "editor" ), await correction( fixtures.other.version ) ) );
                await allowed( "editor-cl009: CL009's changelog", async () => service( "changelog-save", as( "editor-cl009" ), await correction( fixtures.own.version ) ) );
            } );

            it( "the upload route is an editor's of the spec, in both steps: the editor of CL009 uploads into CL009 alone, and every other is refused", async () => {
                // A list as the seed published it, its last entry's description changed: what an editor would upload.
                const fileOf = async ( spec ) => {
                    const content = structuredClone( await seedContent( spec, SEED.nomenclatures ) );
                    content.list.entries[ content.list.entries.length - 1 ].description.bg = "Описание, променено от таблицата на достъпа";
                    return Buffer.from( codeListCsv( content ) );
                };
                const files = { CL008: await fileOf( "CL008" ), CL009: await fileOf( "CL009" ) };
                for ( const step of [ "check", "load" ] ) {
                    for ( const username of [ ...NOT_EDITORS, "editor-cl009" ] ) {
                        await refused( `${ username }: CL008, ${ step }`, () => upload( "CL008", step, as( username ), files.CL008 ) );
                    }
                    await allowed( `editor: CL008, ${ step }`, () => upload( "CL008", step, as( "editor" ), files.CL008 ) );
                    await allowed( `editor-cl009: CL009, ${ step }`, () => upload( "CL009", step, as( "editor-cl009" ), files.CL009 ) );
                }
            } );

            // CL009's development version starts here in no release, its conflict kept, and leaves in a release under review.
            it( "release-submit is an editor's of every version's spec: the editor of CL009 submits CL009's alone, and every other is refused", async () => {
                const own = fixtures.own.version;
                await data( async ( db ) => {
                    assert.deepEqual( await listConflicts( db, own ), [], "CL009's conflict is settled" );
                    assert.equal( ( await db.get( "SELECT release_id FROM versions WHERE id = ?", [ own ] ) ).release_id, null, "CL009's version is in no release" );
                } );
                const other = await data( ( db, store ) => developing( db, store, "CL012" ) );
                const body = ( version ) => ( { versions: [ version ], summary: { ...SUMMARY } } );
                for ( const username of [ ...NOT_EDITORS, "editor-cl009" ] ) {
                    await refused( `${ username }: CL012's`, () => service( "release-submit", as( username ), body( other ) ) );
                }
                await allowed( "editor: CL012's", () => service( "release-submit", as( "editor" ), body( other ) ) );
                fixtures.ownRelease = ( await dataOf( await allowed( "editor-cl009: CL009's", () => service( "release-submit", as( "editor-cl009" ), body( own ) ) ) ) ).release;
            } );

            // CL009's release starts here under review, and leaves under review again, in its second round.
            it( "release-resubmit is an editor's of every spec in the release: the editor of CL009 resubmits a release of CL009 alone, and every other is refused", async () => {
                assert.ok( fixtures.ownRelease, "the editor of CL009 submitted a release above" );
                await data( ( db ) => returned( db, fixtures.ownRelease ) );
                const { release: other } = await data( ( db, store ) => returnedRelease( db, store, [ "CL013" ] ) );
                for ( const username of [ ...NOT_EDITORS, "editor-cl009" ] ) {
                    await refused( `${ username }: CL013's release`, () => service( "release-resubmit", as( username ), { release: other } ) );
                }
                await allowed( "editor: CL013's release", () => service( "release-resubmit", as( "editor" ), { release: other } ) );
                await allowed( "editor-cl009: CL009's release", () => service( "release-resubmit", as( "editor-cl009" ), { release: fixtures.ownRelease } ) );
            } );

            // CL009's release starts here under review, and leaves abandoned, its version back in development.
            it( "version-withdraw is an editor's of every spec in the release: the editor of CL009 withdraws from a release of CL009 alone, and every other is refused", async () => {
                assert.ok( fixtures.ownRelease, "the editor of CL009 submitted a release above" );
                await data( ( db ) => returned( db, fixtures.ownRelease ) );
                const { release, versions } = await data( ( db, store ) => returnedRelease( db, store, [ "CL014" ] ) );
                // As the screen sends it: the release asked about, and the consequence it stated, the last version abandoning its release.
                const body = ( version, of ) => ( { version: version, release: of, abandons: true } );
                for ( const username of [ ...NOT_EDITORS, "editor-cl009" ] ) {
                    await refused( `${ username }: CL014's`, () => service( "version-withdraw", as( username ), body( versions.CL014, release ) ) );
                }
                // Authorised on their own release, a version of another one is not withdrawn from it: the write holds to the release the
                // request was authorised on, where it once found the version's release again for itself (CodeRabbit on PR 11, roles.js:209).
                let kept = null;
                await refused( "editor-cl009: CL014's version, named with CL009's release", async () => {
                    const response = await service( "version-withdraw", as( "editor-cl009" ), body( versions.CL014, fixtures.ownRelease ) );
                    kept = response.clone();
                    return response;
                }, 409 );
                assert.equal( ( await kept.json() ).exception.data.details, "studio.refused.withdraw-changed", "refused as a release that has changed" );
                await allowed( "editor: CL014's", () => service( "version-withdraw", as( "editor" ), body( versions.CL014, release ) ) );
                await allowed( "editor-cl009: CL009's", () => service( "version-withdraw", as( "editor-cl009" ), body( fixtures.own.version, fixtures.ownRelease ) ) );
            } );
        } );
    } );
} );
