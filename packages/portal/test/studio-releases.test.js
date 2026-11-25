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
 * Submitting, my releases and the release screen's editor side (plan 9b, Task 8), against a real server on a copy of the seed:
 * an editor submits development versions with a summary in both languages, reads what the approver returned with the comments and
 * who wrote them, resubmits it as a new round, and withdraws a version, a release left empty being abandoned. A limited editor
 * acts only on a release whose every spec is theirs, and a reader on none. Every refused write leaves the data as it found it.
 * The releases are made through the data layer's lifecycle functions (support/rounds.js); the editor's own actions go through
 * `/app/release-submit`, `/app/release-resubmit` and `/app/version-withdraw`, as the screens send them.
 */

/* global document -- the functions handed to `waitForFunction` and `$eval` run in the browser. */

const { after, before, describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
// First: it sets the environment ti-engine reads as it loads.
const { IN_CI, SEEDED, startPortal } = require( "./support/server" );
const { grant, signIn } = require( "./support/staff" );
const { ACTORS, SUMMARY, developing, returned, returnedRelease, withPortalData } = require( "./support/rounds" );
const { listReleases, submitRelease } = require( "@health-dev-portal/data/releases" );
const { EVERY_SPEC, ROLE } = require( "@health-dev-portal/data/staff" );
const catalogue = require( "../studio/labels.json" );

const labelOf = ( key ) => key.split( "." ).reduce( ( node, part ) => ( node ? node[ part ] : undefined ), catalogue );
const SYNTHETIC_BLOCKING = "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, ?, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )";
const SYNTHETIC_CONFLICT = "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( ?, ?, 'synthetic', ? )";

// A refusal's reasons on a version the person may not see name no spec, which no request reaches over HTTP: a limited editor is refused
// any release that holds another's spec before a reason is read. So the shaping is asked directly.
describe( "A refused submission's reasons", () => {

    it( "names the spec of a version the person may see, never one they may not, and gives each reason a label", () => {
        const { reasonsFor } = require( "#studio/releases" );
        const limited = { user: { roles: [ "studio:editor" ] }, studio: { key: "local:editor-cl009", editorSpecs: [ "CL009" ] } };
        const reasons = [ { version: "v-own", rule: "blocking" }, { version: "v-other", rule: "conflict" }, { version: "v-other", rule: "past" }, { version: null, rule: "open" } ];
        const specs = new Map( [ [ "v-own", "CL009" ], [ "v-other", "CL008" ] ] );
        assert.deepEqual( reasonsFor( limited, reasons, specs ), [
            { version: "v-own", spec: "CL009", rule: "blocking", label: "studio.development.blocker.blocking" },
            { version: "v-other", spec: null, rule: "conflict", label: "studio.development.blocker-elsewhere.conflict" },
            { version: "v-other", spec: null, rule: "past", label: "studio.refused.submit.past" },
            { version: null, spec: null, rule: "open", label: "studio.refused.submit.open" }
        ] );
        const reader = { user: { roles: [ "studio:reader" ] }, studio: { key: "local:reader", editorSpecs: [] } };
        assert.deepEqual( reasonsFor( reader, reasons.slice( 0, 2 ), specs ).map( ( one ) => [ one.spec, one.label ] ),
            [ [ "CL009", "studio.development.blocker.blocking" ], [ "CL008", "studio.development.blocker.conflict" ] ] );
        for ( const one of reasonsFor( limited, reasons, specs ) ) {
            assert.ok( labelOf( one.label ) && labelOf( one.label ).bg && labelOf( one.label ).en, one.label );
        }
    } );
} );

describe( "Submit, my releases, and the release screen's editor side", { skip: !SEEDED && "build the seed first: npm run fixtures:fetch, then npm test --workspace packages/portal" }, () => {

    let portal;
    const sessions = new Map();
    before( async () => {
        portal = await startPortal();
        const everyone = [ "editor", "editor-cl009", "reader", "approver", "nobody", "admin" ];
        for ( const username of everyone ) {
            await signIn( portal.url, username );
        }
        await grant( portal.database, "editor", [ { role: ROLE.EDITOR, spec: EVERY_SPEC } ] );
        await grant( portal.database, "editor-cl009", [ { role: ROLE.EDITOR, spec: "CL009" } ] );
        await grant( portal.database, "reader", [ { role: ROLE.READER, spec: EVERY_SPEC } ] );
        await grant( portal.database, "approver", [ { role: ROLE.APPROVER, spec: EVERY_SPEC } ] );
        await grant( portal.database, "admin", [ { role: ROLE.ADMIN, spec: EVERY_SPEC } ] );
        for ( const username of everyone ) {
            sessions.set( username, await signIn( portal.url, username ) );
        }
    } );
    after( async () => {
        if ( portal ) {
            await portal.stop();
        }
    } );

    const data = ( work ) => withPortalData( portal, work );
    const view = ( name, username ) => fetch( `${ portal.url }/app/${ name }`, { redirect: "manual", headers: { accept: "application/json", cookie: sessions.get( username ).cookie } } );
    const dataOf = async ( response, message ) => {
        assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        const body = await response.json();
        assert.equal( body.isSuccessful, true, message );
        return body.data;
    };
    const releasesOf = async ( username ) => ( await dataOf( await view( "releases", username ), `releases as ${ username }` ) ).releases;
    const releaseOf = async ( id, username = "editor" ) => dataOf( await view( `release?id=${ encodeURIComponent( id ) }`, username ), `release ${ id } as ${ username }` );
    const developmentOf = async ( username ) => ( await dataOf( await view( "development", username ), `development as ${ username }` ) );
    const post = ( service, username, body ) => fetch( `${ portal.url }/app/${ service }`, { method: "POST", redirect: "manual",
        headers: { accept: "application/json", "content-type": "application/json", cookie: sessions.get( username ).cookie, "x-xsrf-token": sessions.get( username ).token, origin: portal.url },
        body: JSON.stringify( body ) } );
    const answerOf = async ( response, message ) => {
        assert.equal( response.status, 200, `${ message }: ${ await response.clone().text() }` );
        assert.equal( response.headers.get( "cache-control" ), "no-store", `${ message }: cache` );
        return ( await response.json() ).data;
    };
    // A refusal as the screen reads it: its status and its reason as a label key. Its caching is the framework's own error path, as for any
    // other refusal, so it is not asserted here.
    const refusalOf = async ( response, status, details, message ) => {
        assert.equal( response.status, status, `${ message }: ${ await response.clone().text() }` );
        const body = await response.json();
        assert.equal( body.isSuccessful, false, message );
        if ( details !== undefined ) {
            assert.equal( body.exception.data && body.exception.data.details, details, message );
        }
        return body.exception.data || {};
    };
    // Everything a submission, a round or a withdrawal could write.
    const snapshot = () => data( async ( db ) => JSON.stringify( [
        await db.all( "SELECT id, status, summary_bg, summary_en FROM releases ORDER BY id" ),
        await db.all( "SELECT id, release_id, round_no, submitted_by, decision FROM rounds ORDER BY id" ),
        await db.all( "SELECT round_id, version_id FROM round_versions ORDER BY round_id, version_id" ),
        await db.all( "SELECT id, release_id FROM versions WHERE stage = 'development' ORDER BY id" ),
        await db.all( "SELECT event_no, event, actor FROM release_events ORDER BY event_no" )
    ] ) );
    const asIs = ( value ) => JSON.parse( JSON.stringify( value ) );
    // A withdrawal as the screen sends it, from the release's view the person was asked on: the release, and the consequence the question
    // stated for the version.
    const withdrawal = ( seen, version ) => ( { version: version, release: seen.id, abandons: seen.versions.find( ( one ) => one.id === version ).abandons } );

    // CL008 and CL009 go into one release here, which the later tests return, resubmit and withdraw from.
    const shared = {};

    it( "an editor submits two development versions with a summary in both languages", async () => {
        const [ cl008, cl009 ] = await data( async ( db, store ) => [ await developing( db, store, "CL008" ), await developing( db, store, "CL009" ) ] );
        // The Development screen offers an editor what they may submit, and nobody else anything.
        const offered = async ( username ) => ( await developmentOf( username ) ).versions.filter( ( one ) => one.submittable ).map( ( one ) => one.spec );
        assert.deepEqual( ( await offered( "editor" ) ).filter( ( spec ) => [ "CL008", "CL009" ].includes( spec ) ), [ "CL008", "CL009" ] );
        assert.deepEqual( await offered( "editor-cl009" ), [ "CL009" ] );
        assert.deepEqual( await offered( "reader" ), [] );
        assert.deepEqual( [ ( await developmentOf( "editor" ) ).submitter, ( await developmentOf( "reader" ) ).submitter ], [ true, false ] );
        // Every version's spec must be the editor's, and only an editor submits.
        const before = await snapshot();
        const body = { versions: [ cl008, cl009 ], summary: { ...SUMMARY } };
        await refusalOf( await post( "release-submit", "editor-cl009", body ), 403, undefined, "a limited editor, with another's spec in it" );
        for ( const username of [ "reader", "approver", "admin", "nobody" ] ) {
            assert.equal( ( await post( "release-submit", username, body ) ).status, 403, username );
        }
        assert.equal( await snapshot(), before, "nothing written by a refusal" );

        const answer = await answerOf( await post( "release-submit", "editor", body ), "submitted" );
        assert.equal( typeof answer.release, "string" );
        shared.release = answer.release;
        shared.versions = { CL008: cl008, CL009: cl009 };
        const release = await releaseOf( answer.release );
        assert.deepEqual( [ release.status, release.summary, release.versions.map( ( one ) => one.spec ).sort() ], [ "review", { ...SUMMARY }, [ "CL008", "CL009" ] ] );
        assert.deepEqual( [ release.rounds.length, release.rounds[ 0 ].number, release.rounds[ 0 ].submittedBy, release.rounds[ 0 ].decision ], [ 1, 1, "Test Editor", null ] );
        assert.match( release.rounds[ 0 ].submittedAtText, /\d/ );
        // Under review nothing goes back and nothing is withdrawn.
        assert.deepEqual( [ release.editable, release.canResubmit, release.versions.map( ( one ) => one.canWithdraw ) ], [ true, false, [ false, false ] ] );
        // Recorded under the person's key; shown by their name.
        const rounds = await data( ( db ) => db.all( "SELECT submitted_by FROM rounds WHERE release_id = ?", [ answer.release ] ) );
        assert.deepEqual( rounds.map( ( one ) => one.submitted_by ), [ ACTORS.editor ] );
        const listed = ( await releasesOf( "editor" ) ).find( ( one ) => one.id === answer.release );
        assert.deepEqual( [ listed.status, listed.round.submittedBy, listed.round.decision, listed.round.comments, listed.versions.map( ( one ) => one.spec ).sort() ],
            [ "review", "Test Editor", null, 0, [ "CL008", "CL009" ] ] );
        assert.equal( ( await offered( "editor" ) ).some( ( spec ) => [ "CL008", "CL009" ].includes( spec ) ), false, "submitted, they are offered no more" );
    } );

    it( "a summary in one language is refused", async () => {
        const version = await data( ( db, store ) => developing( db, store, "CL012" ) );
        const before = await snapshot();
        const summaries = [
            [ "no English", { bg: "Само на български" } ],
            [ "English empty", { bg: "Само на български", en: "" } ],
            [ "English blank", { bg: "Само на български", en: "   " } ],
            [ "English null", { bg: "Само на български", en: null } ],
            [ "no Bulgarian", { en: "Only in English" } ],
            [ "no summary", undefined ]
        ];
        for ( const [ name, summary ] of summaries ) {
            await refusalOf( await post( "release-submit", "editor", { versions: [ version ], summary: summary } ), 422, "studio.refused.submit.summary", name );
        }
        // A body that is not the documented shape is refused with a label of its own, and never reaches the data layer.
        const production = await data( async ( db ) => ( await db.get( "SELECT id FROM versions WHERE spec_id = 'CL012' AND stage = 'production'" ) ).id );
        const malformed = [
            [ "an empty body", {} ],
            [ "versions that are text", { versions: version, summary: SUMMARY } ],
            [ "no version", { versions: [], summary: SUMMARY } ],
            [ "a version that is a number", { versions: [ 7 ], summary: SUMMARY } ],
            [ "a version named twice", { versions: [ version, version ], summary: SUMMARY } ],
            // PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021): refused here, never met there as a 500.
            [ "a NUL in a version", { versions: [ `${ version }\u0000` ], summary: SUMMARY } ],
            [ "a NUL in the Bulgarian summary", { versions: [ version ], summary: { bg: "а\u0000б", en: "a" } } ],
            [ "a NUL in the English summary", { versions: [ version ], summary: { bg: "а", en: "\u0000" } } ],
            [ "a summary that is a number", { versions: [ version ], summary: { bg: 7, en: "a" } } ],
            [ "a summary that is text", { versions: [ version ], summary: "both" } ],
            [ "a summary with a field it does not know", { versions: [ version ], summary: { ...SUMMARY, de: "x" } } ],
            [ "a field it does not know", { versions: [ version ], summary: SUMMARY, round: 1 } ],
            [ "a version that is not in development", { versions: [ production ], summary: SUMMARY } ],
            [ "a version that is none", { versions: [ "no-such-version" ], summary: SUMMARY } ]
        ];
        for ( const [ name, body ] of malformed ) {
            const refused = await refusalOf( await post( "release-submit", "editor", body ), 422, undefined, name );
            assert.match( refused.details, /^studio\.refused\./, name );
            assert.ok( labelOf( refused.details ), `${ name }: ${ refused.details } is a label` );
        }
        assert.equal( await snapshot(), before, "nothing written" );
    } );

    it( "a version with a blocking anomaly or an open conflict is refused, with the reason named", async () => {
        const [ blocked, conflicted ] = await data( async ( db, store ) => [ await developing( db, store, "CL012" ), await developing( db, store, "CL014" ) ] );
        await data( async ( db ) => {
            await db.run( SYNTHETIC_BLOCKING, [ blocked, 9101 ] );
            await db.run( SYNTHETIC_CONFLICT, [ "synthetic-release-conflict", conflicted, new Date().toISOString() ] );
        } );
        try {
            const offered = ( await developmentOf( "editor" ) ).versions.filter( ( one ) => [ "CL012", "CL014" ].includes( one.spec ) ).map( ( one ) => one.submittable );
            assert.deepEqual( offered, [ false, false ], "neither is offered" );
            const before = await snapshot();
            const refused = await refusalOf( await post( "release-submit", "editor", { versions: [ blocked, conflicted ], summary: SUMMARY } ), 422, "studio.refused.submit.blocking", "refused" );
            // Every reason, each on its version, named by its spec and with a label to say it by.
            assert.deepEqual( asIs( refused.reasons ), [
                { version: blocked, spec: "CL012", rule: "blocking", label: "studio.development.blocker.blocking" },
                { version: conflicted, spec: "CL014", rule: "conflict", label: "studio.development.blocker.conflict" }
            ] );
            // One already in a release is refused by its own rule: CL009 is under review.
            const released = await refusalOf( await post( "release-submit", "editor", { versions: [ shared.versions.CL009 ], summary: SUMMARY } ), 422, "studio.refused.submit.released", "released" );
            assert.deepEqual( asIs( released.reasons ), [ { version: shared.versions.CL009, spec: "CL009", rule: "released", label: "studio.development.blocker.released" } ] );
            assert.equal( await snapshot(), before, "nothing written" );
        } finally {
            await data( async ( db ) => {
                await db.run( "DELETE FROM anomalies WHERE version_id = ? AND anomaly_no = 9101", [ blocked ] );
                await db.run( "DELETE FROM conflicts WHERE id = 'synthetic-release-conflict'" );
            } );
        }
    } );

    it( "an editor sees what was returned, with the comments and who wrote them", async () => {
        const comments = await data( ( db ) => returned( db, shared.release ) );
        const release = await releaseOf( shared.release );
        const [ round ] = release.rounds;
        assert.deepEqual( [ release.status, round.decision, round.decidedBy ], [ "returned", "returned", "Test Approver" ] );
        assert.match( round.decidedAtText, /\d/ );
        assert.deepEqual( round.comments.map( ( one ) => [ one.text, one.author ] ), comments.map( ( one ) => [ one.text, "Test Approver" ] ) );
        assert.ok( round.comments.every( ( one ) => /\d/.test( one.atText ) ) );
        // What each comment is on: the release, a version by its spec, or a change of the changelog as it was submitted.
        const [ onRelease, ...onVersions ] = round.comments;
        assert.deepEqual( [ onRelease.version, onRelease.spec, onRelease.target ], [ null, null, null ] );
        const onEntry = onVersions.find( ( one ) => one.target !== null );
        assert.match( onEntry.target, /^changelog:/ );
        assert.equal( typeof onEntry.targetText, "string" );
        assert.notEqual( onEntry.targetText, "" );
        assert.deepEqual( onVersions.filter( ( one ) => one.target === null ).map( ( one ) => one.spec ).sort(), [ "CL008", "CL009" ] );
        // The changelog each version went with, as submitted.
        assert.deepEqual( round.changelogs.map( ( one ) => one.spec ).sort(), [ "CL008", "CL009" ] );
        for ( const changelog of round.changelogs ) {
            assert.ok( changelog.entries.length > 0, changelog.spec );
            assert.equal( changelog.total, changelog.entries.length );
            for ( const field of [ "id", "category", "origin", "target", "before", "after", "textBg", "textEn", "dropped", "missing" ] ) {
                assert.ok( field in changelog.entries[ 0 ], `${ changelog.spec } has ${ field }` );
            }
        }
        // It may go back, and each version may be withdrawn, and neither withdrawal alone empties it.
        assert.deepEqual( [ release.editable, release.canResubmit, release.reasons ], [ true, true, [] ] );
        assert.deepEqual( release.versions.map( ( one ) => [ one.canWithdraw, one.abandons ] ), [ [ true, false ], [ true, false ] ] );
        // The release returned to its submitter comes first on their list, with its last round summed up.
        const [ first ] = await releasesOf( "editor" );
        assert.deepEqual( [ first.id, first.returnedToMe, first.status, first.round.submittedBy, first.round.decision, first.round.comments ],
            [ shared.release, true, "returned", "Test Editor", "returned", comments.length ] );
        // Names, never the identity keys behind them.
        for ( const answer of [ release, await releasesOf( "editor" ) ] ) {
            assert.equal( JSON.stringify( answer ).includes( "local:" ), false );
        }
    } );

    it( "an editor resubmits a returned release after correcting it, and it is a new round", async () => {
        // Corrected as the Development screen corrects it.
        const version = await dataOf( await view( "development-version?spec=CL009", "editor" ), "CL009" );
        const [ entry ] = version.entries;
        await answerOf( await post( "changelog-save", "editor", { version: version.version, corrections: [ { entry: entry.id, revision: entry.revision, textEn: "Corrected before going back" } ] } ),
            "corrected" );
        // Only an editor of every spec in it sends it back.
        const before = await snapshot();
        for ( const username of [ "editor-cl009", "reader", "approver", "admin", "nobody" ] ) {
            assert.equal( ( await post( "release-resubmit", username, { release: shared.release } ) ).status, 403, username );
        }
        assert.equal( await snapshot(), before, "nothing written by a refusal" );

        const answer = await answerOf( await post( "release-resubmit", "editor", { release: shared.release } ), "resubmitted" );
        assert.equal( answer.round, 2 );
        const release = await releaseOf( shared.release );
        assert.deepEqual( [ release.status, release.rounds.map( ( one ) => [ one.number, one.submittedBy, one.decision ] ) ],
            [ "review", [ [ 1, "Test Editor", "returned" ], [ 2, "Test Editor", null ] ] ] );
        const textOf = ( round ) => round.changelogs.find( ( one ) => one.spec === "CL009" ).entries.find( ( one ) => one.id === entry.id ).textEn;
        assert.equal( textOf( release.rounds[ 1 ] ), "Corrected before going back", "the new round holds the correction" );
        assert.notEqual( textOf( release.rounds[ 0 ] ), "Corrected before going back", "the first keeps what it was submitted with" );
        assert.deepEqual( [ release.canResubmit, release.versions.map( ( one ) => one.canWithdraw ) ], [ false, [ false, false ] ] );
        // Sent again while under review: refused by the round's own rule, the reason on the release as a whole.
        const open = await refusalOf( await post( "release-resubmit", "editor", { release: shared.release } ), 422, "studio.refused.submit.open", "open" );
        assert.deepEqual( asIs( open.reasons ), [ { version: null, spec: null, rule: "open", label: "studio.refused.submit.open" } ] );
        // A body that is not the documented shape.
        const after = await snapshot();
        for ( const [ name, body ] of [ [ "an empty body", {} ], [ "a release that is a number", { release: 7 } ], [ "a NUL in the release", { release: `${ shared.release }\u0000` } ],
            [ "a field it does not know", { release: shared.release, add: [] } ] ] ) {
            const refused = await refusalOf( await post( "release-resubmit", "editor", body ), 422, undefined, name );
            assert.match( refused.details, /^studio\.refused\./, name );
        }
        await refusalOf( await post( "release-resubmit", "editor", { release: "no-such-release" } ), 404, "studio.refused.no-release", "no such release" );
        assert.equal( await snapshot(), after, "nothing written" );
    } );

    it( "an editor withdraws a version from a returned release, and a release left empty is abandoned", async () => {
        await data( ( db ) => returned( db, shared.release ) );
        const seen = await releaseOf( shared.release );
        assert.deepEqual( seen.versions.map( ( one ) => one.abandons ), [ false, false ], "with two versions in it, neither abandons the release" );
        const before = await snapshot();
        for ( const username of [ "editor-cl009", "reader", "approver", "admin", "nobody" ] ) {
            assert.equal( ( await post( "version-withdraw", username, withdrawal( seen, shared.versions.CL009 ) ) ).status, 403, username );
        }
        assert.equal( await snapshot(), before, "nothing written by a refusal" );

        assert.deepEqual( await answerOf( await post( "version-withdraw", "editor", withdrawal( seen, shared.versions.CL008 ) ), "CL008 withdrawn" ),
            { release: shared.release, abandoned: false } );
        // CL009 was asked about beside CL008, as leaving the release with it: withdrawn now it would abandon the release, which the person was
        // never asked. Refused, nothing written (CodeRabbit on PR 11).
        const asked = await snapshot();
        await refusalOf( await post( "version-withdraw", "editor", withdrawal( seen, shared.versions.CL009 ) ), 409, "studio.refused.withdraw-changed", "asked before CL008 left" );
        assert.equal( await snapshot(), asked, "nothing written by the refusal" );
        const left = await releaseOf( shared.release );
        assert.deepEqual( [ left.status, left.versions.map( ( one ) => [ one.spec, one.canWithdraw, one.abandons ] ) ], [ "returned", [ [ "CL009", true, true ] ] ],
            "the last version left says that withdrawing it abandons the release" );
        const free = ( await developmentOf( "editor" ) ).versions.find( ( one ) => one.spec === "CL008" );
        assert.deepEqual( [ free.release, free.submittable ], [ null, true ], "free to be submitted again" );

        assert.deepEqual( await answerOf( await post( "version-withdraw", "editor", withdrawal( left, shared.versions.CL009 ) ), "CL009 withdrawn" ), { release: shared.release, abandoned: true } );
        const empty = await releaseOf( shared.release );
        assert.deepEqual( [ empty.status, empty.versions, empty.canResubmit, empty.editable ], [ "abandoned", [], false, false ] );
        assert.deepEqual( empty.events.filter( ( one ) => one.event === "withdrawn" ).map( ( one ) => one.actor ), [ "Test Editor", "Test Editor" ] );
        // Still on its submitter's list, with its history.
        const listed = ( await releasesOf( "editor" ) ).find( ( one ) => one.id === shared.release );
        assert.deepEqual( [ listed.status, listed.versions ], [ "abandoned", [] ] );
        assert.deepEqual( empty.rounds.map( ( one ) => one.changelogs.map( ( changelog ) => changelog.spec ).sort() ), [ [ "CL008", "CL009" ], [ "CL008", "CL009" ] ],
            "each round still names the versions it held, though they have left" );
        // Withdrawn already: refused, by name.
        const after = await snapshot();
        await refusalOf( await post( "version-withdraw", "editor", withdrawal( left, shared.versions.CL009 ) ), 422, "studio.refused.version-not-in-release", "withdrawn already" );
        const sent = withdrawal( left, shared.versions.CL009 );
        for ( const [ name, body ] of [ [ "an empty body", {} ], [ "a version that is a number", { ...sent, version: 7 } ], [ "a NUL in the version", { ...sent, version: `${ sent.version }\u0000` } ],
            [ "no release", { version: sent.version, abandons: true } ], [ "a NUL in the release", { ...sent, release: `${ sent.release }\u0000` } ],
            [ "no consequence", { version: sent.version, release: sent.release } ], [ "a consequence that is text", { ...sent, abandons: "true" } ],
            [ "a field it does not know", { ...sent, add: [] } ] ] ) {
            const refused = await refusalOf( await post( "version-withdraw", "editor", body ), 422, undefined, name );
            assert.match( refused.details, /^studio\.refused\./, name );
        }
        assert.equal( await snapshot(), after, "nothing written" );
    } );

    it( "a limited editor cannot resubmit or withdraw from a release that also holds another's spec, and does not see it", async () => {
        const { release, versions } = await data( ( db, store ) => returnedRelease( db, store, [ "CL008", "CL009" ] ) );
        shared.twoSpecs = release;
        const before = await snapshot();
        assert.equal( ( await releasesOf( "editor-cl009" ) ).some( ( one ) => one.id === release ), false, "not on their list" );
        await refusalOf( await view( `release?id=${ release }`, "editor-cl009" ), 403, undefined, "not theirs to read" );
        await refusalOf( await post( "release-resubmit", "editor-cl009", { release: release } ), 403, undefined, "not theirs to resubmit" );
        await refusalOf( await post( "version-withdraw", "editor-cl009", withdrawal( await releaseOf( release ), versions.CL009 ) ), 403, undefined, "not theirs to withdraw from, though CL009 is theirs" );
        assert.equal( await snapshot(), before, "nothing written" );
        // Nothing on their list holds a spec that is not theirs: the seed's releases of other specs are not there either.
        for ( const one of await releasesOf( "editor-cl009" ) ) {
            assert.ok( one.versions.every( ( version ) => version.spec === "CL009" ), JSON.stringify( one.versions ) );
        }
        // An editor of every spec may.
        const mine = await releaseOf( release );
        assert.deepEqual( [ mine.editable, mine.canResubmit, mine.versions.map( ( one ) => one.canWithdraw ) ], [ true, true, [ true, true ] ] );
    } );

    // A withdrawal that empties a release abandons it, and an abandoned release holds no version: a limited editor would otherwise lose
    // sight of what they submitted, since no spec in it shows it to be theirs (Task 5's carry).
    it( "a limited editor sees a release they submitted even once a withdrawal has emptied it, and never one that holds another's spec", async () => {
        // CL009 out of the two-spec release, so that the limited editor may submit it alone.
        const two = await releaseOf( shared.twoSpecs );
        await answerOf( await post( "version-withdraw", "editor", withdrawal( two, two.versions.find( ( one ) => one.spec === "CL009" ).id ) ), "freed" );
        const cl009 = ( await developmentOf( "editor-cl009" ) ).versions.find( ( one ) => one.spec === "CL009" );
        assert.equal( cl009.submittable, true );
        const { release } = await answerOf( await post( "release-submit", "editor-cl009", { versions: [ cl009.version ], summary: SUMMARY } ), "their own" );
        assert.ok( ( await releasesOf( "editor-cl009" ) ).some( ( one ) => one.id === release ), "on their list" );
        await data( ( db ) => returned( db, release ) );
        const theirs = await releaseOf( release, "editor-cl009" );
        assert.deepEqual( [ theirs.editable, theirs.canResubmit, theirs.versions.map( ( one ) => [ one.canWithdraw, one.abandons ] ) ], [ true, true, [ [ true, true ] ] ] );
        assert.equal( ( await releasesOf( "editor-cl009" ) )[ 0 ].id, release, "returned to them, first on their list" );
        assert.deepEqual( await answerOf( await post( "version-withdraw", "editor-cl009", withdrawal( theirs, cl009.version ) ), "withdrawn" ), { release: release, abandoned: true } );
        const listed = ( await releasesOf( "editor-cl009" ) ).find( ( one ) => one.id === release );
        assert.ok( listed, "still on their list, empty" );
        assert.deepEqual( [ listed.status, listed.versions ], [ "abandoned", [] ] );
        const empty = await releaseOf( release, "editor-cl009" );
        assert.deepEqual( [ empty.status, empty.editable ], [ "abandoned", false ] );
        // The release of CL008 and CL009 is still not theirs to see, now that it holds CL008 alone.
        assert.equal( ( await releasesOf( "editor-cl009" ) ).some( ( one ) => one.id === shared.twoSpecs ), false );
        // Nor is an empty release somebody else submitted: the first one, which the unlimited editor emptied.
        assert.equal( ( await releasesOf( "editor-cl009" ) ).some( ( one ) => one.id === shared.release ), false );
        await refusalOf( await view( `release?id=${ shared.release }`, "editor-cl009" ), 403, undefined, "an empty release of another's" );
    } );

    it( "a reader sees every release and can act on none", async () => {
        const all = await data( async ( db ) => ( await listReleases( db ) ).map( ( one ) => one.id ).sort() );
        for ( const username of [ "reader", "approver" ] ) {
            assert.deepEqual( ( await releasesOf( username ) ).map( ( one ) => one.id ).sort(), all, username );
            for ( const id of all ) {
                const release = await releaseOf( id, username );
                assert.deepEqual( [ release.editable, release.canResubmit, release.reasons, release.versions.some( ( one ) => one.canWithdraw ) ], [ false, false, [], false ], `${ username } ${ id }` );
            }
            assert.deepEqual( ( await releasesOf( username ) ).filter( ( one ) => one.returnedToMe ), [], `${ username } submitted none` );
        }
        const before = await snapshot();
        const free = ( await developmentOf( "editor" ) ).versions.find( ( one ) => one.spec === "CL009" ).version;
        const two = await releaseOf( shared.twoSpecs );
        for ( const username of [ "reader", "approver" ] ) {
            await refusalOf( await post( "release-submit", username, { versions: [ free ], summary: SUMMARY } ), 403, undefined, `${ username } submits` );
            await refusalOf( await post( "release-resubmit", username, { release: shared.twoSpecs } ), 403, undefined, `${ username } resubmits` );
            await refusalOf( await post( "version-withdraw", username, withdrawal( two, two.versions[ 0 ].id ) ), 403, undefined, `${ username } withdraws` );
        }
        assert.equal( await snapshot(), before, "nothing written" );
        // A studio admin with no other role, and a person with none, read no release at all.
        for ( const username of [ "admin", "nobody" ] ) {
            assert.equal( ( await view( "releases", username ) ).status, 403, username );
            assert.equal( ( await view( `release?id=${ shared.twoSpecs }`, username ) ).status, 403, username );
        }
        // An approved release, as the seed's in production and testing are, offers even an editor of every spec nothing to send back or
        // withdraw: the editor's actions are a returned release's (design §6.2).
        for ( const approved of ( await releasesOf( "editor" ) ).filter( ( one ) => one.status === "accepted" ) ) {
            const read = await releaseOf( approved.id );
            assert.deepEqual( [ read.canResubmit, read.reasons, read.versions.some( ( one ) => one.canWithdraw ) ], [ false, [], false ], approved.id );
        }
        await refusalOf( await view( "release?id=no-such-release", "reader" ), 404, "studio.refused.no-release", "no such release" );
        await refusalOf( await view( "release", "reader" ), 422, "studio.refused.no-release", "no release named" );
        await refusalOf( await view( `release?id=${ encodeURIComponent( "a\u0000b" ) }`, "reader" ), 422, "studio.refused.no-release", "a NUL in the ID" );
    } );

    // A withdrawal is an event on the version withdrawn. A release left holding only a limited editor's spec is theirs to see, and its events
    // gave them the other spec's withdrawn version, who withdrew it and when, which the rounds leave out (CodeRabbit on PR 11, releases.js:236).
    it( "a limited editor sees no event on a version of another's spec", async () => {
        const { release, versions } = await data( ( db, store ) => returnedRelease( db, store, [ "CL022", "CL009" ] ) );
        await answerOf( await post( "version-withdraw", "editor", withdrawal( await releaseOf( release ), versions.CL022 ) ), "CL022 out" );
        const theirs = await releaseOf( release, "editor-cl009" );
        assert.deepEqual( theirs.versions.map( ( one ) => one.spec ), [ "CL009" ], "the release is theirs to see now" );
        assert.equal( JSON.stringify( theirs ).includes( versions.CL022 ), false, "the other spec's version is named nowhere" );
        assert.equal( theirs.events.some( ( one ) => one.event === "withdrawn" ), false, "nor its withdrawal" );
        // An editor of every spec, and a reader, see it.
        for ( const username of [ "editor", "reader" ] ) {
            assert.deepEqual( ( await releaseOf( release, username ) ).events.filter( ( one ) => one.event === "withdrawn" ).map( ( one ) => one.version ), [ versions.CL022 ], username );
        }
        // CL009 free again, for the tests after.
        await answerOf( await post( "version-withdraw", "editor", withdrawal( await releaseOf( release ), versions.CL009 ) ), "CL009 out" );
    } );

    // A release from before the summary was required in both languages shows the one it has, marked as that language, so that a screen
    // reader reads it in its own (WCAG 3.1.2).
    it( "shows a summary written in one language only in that language, and says which", async () => {
        const release = await data( async ( db, store ) => submitRelease( db, { versions: [ await developing( db, store, "CL013" ) ], summary: { bg: null, en: "Only in English" },
            actor: ACTORS.editor, now: new Date() } ) );
        const listed = ( await releasesOf( "editor" ) ).find( ( one ) => one.id === release );
        assert.deepEqual( [ listed.summaryText, listed.summaryLanguage ], [ "Only in English", "en" ] );
        const both = ( await releasesOf( "editor" ) ).find( ( one ) => one.id === shared.twoSpecs );
        assert.deepEqual( [ both.summaryText, both.summaryLanguage ], [ SUMMARY.bg, "bg" ], "the screen's language when the summary has it" );
    } );

    it( "the Releases entry stays lit on the list and on a release", async () => {
        const response = await fetch( `${ portal.url }/app/config`, { headers: { accept: "application/json", cookie: sessions.get( "editor" ).cookie } } );
        const mapping = ( await response.json() ).data.sidebarNavMapping;
        assert.deepEqual( [ mapping.releases, mapping.release ], [ "releases", "releases" ] );
    } );

    describe( "the release screens, in Chromium", () => {
        let browser = null;
        let skip = null;

        before( async () => {
            const { chromium } = require( "playwright" );
            try {
                browser = await chromium.launch();
            } catch ( error ) {
                if ( IN_CI ) {
                    throw new Error( "Chromium is not installed: CI runs `npx playwright install --with-deps chromium` first.", { cause: error } );
                }
                skip = "Chromium is not installed (npx playwright install chromium)";
            }
        } );
        after( async () => {
            if ( browser !== null ) {
                await browser.close();
            }
        } );

        // A screen, signed in as the person, in English. No dialog of the browser's own is ever expected: the screens ask in the page.
        const open = async ( username, address, selector ) => {
            const context = await browser.newContext();
            const page = await context.newPage();
            const dialogs = [];
            page.on( "dialog", ( dialog ) => {
                dialogs.push( dialog.message() );
                dialog.dismiss().catch( () => {} );
            } );
            const session = await signIn( portal.url, username );
            await context.addCookies( session.cookie.split( "; " ).map( ( pair ) => ( { name: pair.slice( 0, pair.indexOf( "=" ) ), value: pair.slice( pair.indexOf( "=" ) + 1 ), url: portal.url } ) ) );
            await page.goto( new URL( "/language/en", portal.url ).href );
            await page.goto( new URL( address, portal.url ).href );
            await page.waitForSelector( selector );
            await page.waitForLoadState( "networkidle" );
            return { context, page, dialogs };
        };
        const posts = ( page, service ) => {
            const sent = [];
            page.on( "request", ( request ) => request.method() === "POST" && new URL( request.url() ).pathname === `/app/${ service }` && sent.push( request.postData() ) );
            return sent;
        };
        // Holds the service's answer until `release` is called, so that the screen can be read while the write is in flight.
        const hold = async ( page, service ) => {
            let arrive = null;
            let release = null;
            const arrived = new Promise( ( resolve ) => {
                arrive = resolve;
            } );
            const released = new Promise( ( resolve ) => {
                release = resolve;
            } );
            await page.route( ( url ) => url.pathname === `/app/${ service }`, async ( route ) => {
                const response = await route.fetch();
                arrive();
                await released;
                await route.fulfill( { response: response } ).catch( () => {} );
            } );
            return { arrived, release: () => release() };
        };
        const active = ( page ) => page.evaluate( () => document.activeElement && document.activeElement.id );
        // Focus is moved once the screen has drawn, a moment after the click: waited for, then asserted either way.
        const focused = async ( page, id, message ) => {
            await page.waitForFunction( ( wanted ) => document.activeElement && document.activeElement.id === wanted, id, { timeout: 5000 } ).catch( () => {} );
            assert.equal( await active( page ), id, message );
        };
        const disabled = ( page, selector ) => page.$eval( selector, ( element ) => element.disabled );

        it( "submits the chosen development versions once from the Development screen, holding the form meanwhile, and opens the new release", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            await data( async ( db, store ) => {
                await developing( db, store, "CL016" );
                await developing( db, store, "CL018" );
            } );
            const { context: browserContext, page, dialogs } = await open( "editor", "/app/development", "#ti-development-submit-form" );
            try {
                const sent = posts( page, "release-submit" );
                const candidate = async ( spec ) => page.$eval( `#ti-development-submit-form input[type="checkbox"][data-spec="${ spec }"]`, ( element ) => element.id );
                const names = await page.$$eval( "#ti-development-submit-form input[type=\"checkbox\"]", ( elements ) => elements.map( ( element ) => element.labels[ 0 ].textContent.trim() ) );
                assert.equal( new Set( names ).size, names.length, `each choice is named by its spec: ${ names.join( " | " ) }` );
                assert.equal( await disabled( page, "#ti-development-submit-button" ), true, "nothing chosen yet" );
                await page.check( `#${ await candidate( "CL016" ) }` );
                await page.check( `#${ await candidate( "CL018" ) }` );
                await page.fill( "#ti-development-summary-bg", "Синтетично издание от екрана" );
                assert.equal( await disabled( page, "#ti-development-submit-button" ), true, "the summary in one language only" );
                await page.fill( "#ti-development-summary-en", "A synthetic release from the screen" );
                const held = await hold( page, "release-submit" );
                await page.click( "#ti-development-submit-button" );
                await held.arrived;
                for ( const selector of [ `#${ await candidate( "CL016" ) }`, `#${ await candidate( "CL018" ) }`, "#ti-development-summary-bg", "#ti-development-summary-en", "#ti-development-submit-button" ] ) {
                    assert.equal( await disabled( page, selector ), true, `${ selector } while submitting` );
                }
                await page.evaluate( "Alpine.$data( document.querySelector( '[x-data=\"tiStudioDevelopment\"]' ) ).submit()" );
                held.release();
                await page.waitForSelector( "#ti-release-title" );
                await focused( page, "ti-release-title", "on the new release's title" );
                assert.equal( sent.length, 1, "one request, however often Submit is pressed" );
                assert.deepEqual( dialogs, [] );
                const id = new URL( page.url() ).searchParams.get( "id" );
                const release = await releaseOf( id );
                assert.deepEqual( [ release.status, release.summary, release.versions.map( ( one ) => one.spec ).sort() ],
                    [ "review", { bg: "Синтетично издание от екрана", en: "A synthetic release from the screen" }, [ "CL016", "CL018" ] ] );
            } finally {
                await browserContext.close();
            }
        } );

        it( "lists every reason a submission is refused for, keeps what was typed, and moves focus to the reasons", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const [ blocked, conflicted ] = await data( async ( db, store ) => [ await developing( db, store, "CL019" ), await developing( db, store, "CL020" ) ] );
            const { context: browserContext, page } = await open( "editor", "/app/development", "#ti-development-submit-form" );
            try {
                const candidate = ( spec ) => `#ti-development-submit-form input[type="checkbox"][data-spec="${ spec }"]`;
                await page.check( candidate( "CL019" ) );
                await page.check( candidate( "CL020" ) );
                await page.fill( "#ti-development-summary-bg", "Отказано синтетично издание" );
                await page.fill( "#ti-development-summary-en", "A refused synthetic release" );
                // Both fall foul of a rule after the screen read them.
                await data( async ( db ) => {
                    await db.run( SYNTHETIC_BLOCKING, [ blocked, 9201 ] );
                    await db.run( SYNTHETIC_CONFLICT, [ "synthetic-browser-conflict", conflicted, new Date().toISOString() ] );
                } );
                await page.click( "#ti-development-submit-button" );
                await page.waitForSelector( "#ti-development-submit-reasons li" );
                await focused( page, "ti-development-submit-refused", "on the reasons" );
                const reasons = await page.$$eval( "#ti-development-submit-reasons li", ( elements ) => elements.map( ( element ) => element.textContent.trim() ) );
                assert.equal( reasons.length, 2, reasons.join( " | " ) );
                assert.match( reasons[ 0 ], /CL019.*blocking anomaly/ );
                assert.match( reasons[ 1 ], /CL020.*open conflict/ );
                assert.equal( await page.inputValue( "#ti-development-summary-bg" ), "Отказано синтетично издание", "the Bulgarian summary is kept" );
                assert.equal( await page.inputValue( "#ti-development-summary-en" ), "A refused synthetic release", "the English summary is kept" );
            } finally {
                await browserContext.close();
                await data( async ( db ) => {
                    await db.run( "DELETE FROM anomalies WHERE version_id = ? AND anomaly_no = 9201", [ blocked ] );
                    await db.run( "DELETE FROM conflicts WHERE id = 'synthetic-browser-conflict'" );
                } );
            }
        } );

        it( "asks in the page before withdrawing, naming the version and saying the release will be abandoned", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { release, versions } = await data( ( db, store ) => returnedRelease( db, store, [ "CL021" ] ) );
            const { context: browserContext, page, dialogs } = await open( "editor", `/app/release?id=${ release }`, "#ti-release-versions" );
            try {
                const sent = posts( page, "version-withdraw" );
                const button = await page.$eval( "#ti-release-versions button", ( element ) => element.id );
                assert.match( await page.$eval( `#${ button }`, ( element ) => element.getAttribute( "aria-label" ) ), /^Withdraw.*CL021/, "named by its row" );
                await page.click( `#${ button }` );
                await page.waitForSelector( "#ti-release-confirm" );
                await focused( page, "ti-release-confirm-title", "on the question" );
                const asked = await page.$eval( "#ti-release-confirm", ( element ) => element.textContent );
                assert.match( asked, /CL021/, "the version is named" );
                assert.match( asked, /abandoned/, "and the release's end is said" );
                // Kept: nothing is sent, and focus goes back to the row's button.
                await page.click( "#ti-release-confirm-no" );
                await focused( page, button, "back on the row's Withdraw" );
                assert.equal( await page.$( "#ti-release-confirm" ), null );
                assert.equal( sent.length, 0 );
                assert.equal( ( await releaseOf( release ) ).status, "returned" );
                // Confirmed: withdrawn, once.
                await page.click( `#${ button }` );
                await page.waitForSelector( "#ti-release-confirm-yes" );
                const held = await hold( page, "version-withdraw" );
                await page.click( "#ti-release-confirm-yes" );
                await held.arrived;
                for ( const selector of [ "#ti-release-confirm-yes", "#ti-release-confirm-no", `#${ button }` ] ) {
                    assert.equal( await disabled( page, selector ), true, `${ selector } while withdrawing` );
                }
                await page.evaluate( "Alpine.$data( document.querySelector( '[x-data=\"tiStudioRelease\"]' ) ).withdraw()" );
                held.release();
                await page.waitForFunction( () => document.querySelector( "#ti-release-status" ).textContent.includes( "abandoned" ) );
                await focused( page, "ti-release-title", "on the release's title" );
                assert.equal( sent.length, 1, "one request" );
                assert.deepEqual( JSON.parse( sent[ 0 ] ), { version: versions.CL021, release: release, abandons: true }, "the release asked about, and the consequence stated" );
                assert.deepEqual( dialogs, [], "no dialog of the browser's own" );
                assert.equal( ( await releaseOf( release ) ).status, "abandoned" );
            } finally {
                await browserContext.close();
            }
        } );

        // The question said the release stays; another editor's withdrawal in between would make this one abandon it. The write refuses what
        // the person did not confirm, and the question asked again says what withdrawing does now (CodeRabbit on PR 11, studio.js:1966).
        it( "never withdraws on a question that no longer holds, and asks again with the release as it is", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { release, versions } = await data( ( db, store ) => returnedRelease( db, store, [ "CL023", "CL024" ] ) );
            const { context: browserContext, page } = await open( "editor", `/app/release?id=${ release }`, "#ti-release-versions" );
            try {
                const row = async ( spec ) => page.$$eval( "#ti-release-versions button", ( buttons, name ) => buttons.find( ( button ) => button.getAttribute( "aria-label" ).includes( name ) ).id, spec );
                await page.click( `#${ await row( "CL023" ) }` );
                await page.waitForSelector( "#ti-release-confirm" );
                assert.doesNotMatch( await page.$eval( "#ti-release-confirm", ( element ) => element.textContent ), /abandoned|изоставено/, "asked as leaving the release" );
                // Meanwhile another editor takes CL024 out.
                const seen = await releaseOf( release );
                await answerOf( await post( "version-withdraw", "editor", withdrawal( seen, versions.CL024 ) ), "CL024 out meanwhile" );
                await page.click( "#ti-release-confirm-yes" );
                await page.waitForSelector( "#ti-release-refused" );
                assert.match( await page.$eval( "#ti-release-refused", ( element ) => element.textContent ), /changed after you confirmed|промени, след като потвърдихте/ );
                assert.deepEqual( [ ( await releaseOf( release ) ).status, ( await releaseOf( release ) ).versions.map( ( one ) => one.spec ) ], [ "returned", [ "CL023" ] ], "nothing withdrawn" );
                // Read again, the question asked now says the release ends with it.
                await page.waitForFunction( () => document.querySelectorAll( "#ti-release-versions button" ).length === 1 );
                await page.click( `#${ await row( "CL023" ) }` );
                await page.waitForSelector( "#ti-release-confirm" );
                assert.match( await page.$eval( "#ti-release-confirm", ( element ) => element.textContent ), /abandoned|изоставено/, "asked again, as abandoning it" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "resubmits once, holding every control meanwhile, and moves focus to the release's title", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { release } = await data( ( db, store ) => returnedRelease( db, store, [ "CL015", "CL017" ] ) );
            const { context: browserContext, page } = await open( "editor", `/app/release?id=${ release }`, "#ti-release-resubmit" );
            try {
                const sent = posts( page, "release-resubmit" );
                // The comments are shown with who wrote them.
                const history = await page.$eval( "#ti-release-history", ( element ) => element.textContent );
                assert.match( history, /Test Approver/ );
                assert.match( history, /Синтетичен коментар към изданието/ );
                const names = await page.$$eval( "#ti-release-versions button", ( elements ) => elements.map( ( element ) => element.getAttribute( "aria-label" ) ) );
                assert.equal( new Set( names ).size, 2, `each Withdraw is named by its row: ${ names.join( " | " ) }` );
                const held = await hold( page, "release-resubmit" );
                await page.click( "#ti-release-resubmit" );
                await held.arrived;
                for ( const selector of [ "#ti-release-resubmit", "#ti-release-back", ...( await page.$$eval( "#ti-release-versions button", ( elements ) => elements.map( ( element ) => `#${ element.id }` ) ) ) ] ) {
                    assert.equal( await disabled( page, selector ), true, `${ selector } while resubmitting` );
                }
                await page.evaluate( "Alpine.$data( document.querySelector( '[x-data=\"tiStudioRelease\"]' ) ).resubmit()" );
                held.release();
                await page.waitForFunction( () => document.querySelector( "#ti-release-status" ).textContent.includes( "round 2" ) );
                await focused( page, "ti-release-title", "on the release's title" );
                assert.equal( sent.length, 1, "one request, however often Resubmit is pressed" );
                assert.deepEqual( [ ( await releaseOf( release ) ).status, ( await releaseOf( release ) ).rounds.length ], [ "review", 2 ] );
                assert.equal( await page.$( "#ti-release-resubmit" ), null, "under review, nothing to resubmit" );
            } finally {
                await browserContext.close();
            }
        } );

        // Resubmitted, the release is under review; the read after it failed, and the screen went on offering Resubmit and Withdraw on the
        // state from before the write (CodeRabbit on PR 11). Actions are taken away once a write lands, and given back by a read alone.
        it( "offers no action from before a resubmission when the release cannot be read again", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { release } = await data( ( db, store ) => returnedRelease( db, store, [ "CL025", "CL026" ] ) );
            const { context: browserContext, page } = await open( "editor", `/app/release?id=${ release }`, "#ti-release-resubmit" );
            try {
                assert.equal( ( await page.$$( "#ti-release-versions button" ) ).length, 2, "each version offers Withdraw" );
                await page.route( ( url ) => url.pathname === "/app/release", ( route ) => route.fulfill( { status: 500, contentType: "application/json; charset=utf-8",
                    body: JSON.stringify( { isSuccessful: false, message: "failed", exception: { code: 5000, label: "system.exceptions.5000", httpCode: 500, data: {} } } ) } ) );
                await page.click( "#ti-release-resubmit" );
                await page.waitForFunction( () => document.querySelector( "#ti-release-status" ).textContent.includes( "round 2" ) );
                assert.equal( ( await releaseOf( release ) ).status, "review", "the write landed" );
                // Counted, never compared as handles: a failed assertion on an element handle spent minutes describing it.
                assert.equal( ( await page.$$( "#ti-release-resubmit" ) ).length, 0, "no Resubmit for a release now under review" );
                assert.deepEqual( await page.$$eval( "#ti-release-versions button", ( elements ) => elements.map( ( element ) => element.id ) ), [], "no Withdraw either" );
            } finally {
                await browserContext.close();
            }
        } );

        it( "opens a release from the list with focus on its title, and goes back with focus on its row's Open", { timeout: 90000 }, async ( context ) => {
            if ( skip !== null ) {
                context.skip( skip );
                return;
            }
            const { context: browserContext, page } = await open( "editor", "/app/releases", "#ti-releases-list" );
            try {
                const buttons = await page.$$eval( "#ti-releases-list button, #ti-releases-mine button", ( elements ) => elements.map( ( element ) => [ element.id, element.getAttribute( "aria-label" ) ] ) );
                assert.ok( buttons.length > 1 );
                assert.equal( new Set( buttons.map( ( [ , name ] ) => name ) ).size, buttons.length, "each Open is named by its release" );
                const [ id ] = buttons[ buttons.length - 1 ];
                await page.click( `#${ id }` );
                await page.waitForSelector( "#ti-release-title" );
                await focused( page, "ti-release-title", "after Open" );
                await page.click( "#ti-release-back" );
                await page.waitForSelector( "#ti-releases-list" );
                await focused( page, id, "after Back, on the Open that was pressed" );
                // The sidebar's entry, for every role that reads releases, and for nobody else.
                assert.ok( await page.$( "nav a[href=\"/app/releases\"]" ), "an editor's sidebar" );
            } finally {
                await browserContext.close();
            }
            // Each waits for an entry of its own first, so that the sidebar is known to be drawn before the entry is looked for.
            for ( const [ username, drawn, shown ] of [ [ "reader", "/app/development", true ], [ "approver", "/app/development", true ], [ "admin", "/app/people", false ] ] ) {
                const { context: other, page: theirs } = await open( username, "/studio/", `nav a[href="${ drawn }"]` );
                try {
                    assert.equal( Boolean( await theirs.$( "nav a[href=\"/app/releases\"]" ) ), shown, username );
                } finally {
                    await other.close();
                }
            }
        } );
    } );
} );
