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
 * Submitting a release and its rounds (design record §7.3–§7.4): a release under review is read-only, a blocking anomaly
 * or an open conflict keeps a version out, and each round keeps the changelog as submitted.
 */

const { before, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { migrateSchema } = require( "#schema" );
const { ensureSpec, loadAnomalies, loadItems, storeVersion } = require( "#versions" );
const { memoryStore } = require( "#files" );
const { addChangelogEntry } = require( "#changelog" );
const { applyEdits, recheckVersion } = require( "#editing" );
const { listReleases, loadRelease, releaseOverview, resubmissionRefusals, submissionRefusals, submitRelease, submitRound, withdrawVersion } = require( "#releases" );
const { returnRelease } = require( "#review" );
const { eachDatabase, interleaved } = require( "./support/databases" );
const { ACTOR, APPROVER, BY_EDITOR, NOW, cleanModule, putUnderReview } = require( "./support/lifecycle" );
const { codeListVersion, moduleVersion } = require( "./support/models" );

const SUMMARY = Object.freeze( { bg: "Нова версия", en: null } );
const reasons = ( error ) => error.reasons.map( ( reason ) => [ reason.version, reason.rule ] );

eachDatabase( "Releases", ( db ) => {

    const store = memoryStore();
    const versions = {};
    const developing = async ( spec, kind, content ) => {
        await ensureSpec( db(), spec, kind );
        const id = await storeVersion( db(), { spec: spec, kind: kind, number: null, stage: "development", content: content } );
        await recheckVersion( db(), store, id );
        return id;
    };
    const anEdit = async ( version ) => {
        const row = ( await loadItems( db(), version ) ).find( ( candidate ) => candidate.identity === "contents/lrn" );
        return { op: "update", item: row.item_no, revision: row.revision, data: { ...JSON.parse( row.data ), description: { bg: "ново", en: null } } };
    };

    before( async () => {
        await migrateSchema( db() );
        versions.module = await developing( "e-prescription", "module", cleanModule( "e-prescription", null ) );
        versions.list = await developing( "CL009", "code-list", codeListVersion( "CL009", [ "1", "2" ], null ) );
        // The model repeats contents/note@value, a blocking anomaly (HEL-19).
        versions.defective = await developing( "e-defective", "module", { ...moduleVersion( null ), spec: "e-defective" } );
        versions.conflicted = await developing( "e-conflicted", "module", cleanModule( "e-conflicted", null ) );
        await db().run( "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( 'c', ?, 'element:P001:contents/lrn#1', ? )",
            [ versions.conflicted, NOW.toISOString() ] );
        versions.other = await developing( "e-referral", "module", cleanModule( "e-referral", null ) );
        await addChangelogEntry( db(), versions.module, { category: "breaking", textBg: "Ново съобщение", textEn: null } );
    } );

    it( "submits development versions as one release, under review and read-only", async () => {
        versions.release = await submitRelease( db(), { versions: [ versions.module, versions.list ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        const loaded = await loadRelease( db(), versions.release );
        assert.deepEqual( [ loaded.status, loaded.summary, loaded.rounds.length, loaded.rounds[ 0 ].number, loaded.rounds[ 0 ].submittedBy, loaded.rounds[ 0 ].submittedAt ],
            [ "review", SUMMARY, 1, 1, ACTOR, NOW.toISOString() ] );
        assert.deepEqual( loaded.versions.map( ( version ) => version.id ).sort(), [ versions.module, versions.list ].sort() );
        const snapshot = loaded.rounds[ 0 ].versions.find( ( version ) => version.version === versions.module );
        assert.ok( snapshot.changelog.some( ( entry ) => entry.text_bg === "Ново съобщение" ) );
        assert.deepEqual( loaded.events.map( ( event ) => [ event.event, event.actor ] ), [ [ "submitted", ACTOR ] ] );
        await assert.rejects( applyEdits( db(), store, versions.module, [ await anEdit( versions.module ) ], BY_EDITOR ), { name: "UnderReviewError" } );
    } );

    it( "refuses a version with a blocking anomaly or an open conflict, one already released, and two of one spec, saying which", async () => {
        await assert.rejects( submitRelease( db(), { versions: [ versions.defective, versions.conflicted, versions.module ], summary: SUMMARY, actor: ACTOR, now: NOW } ),
            ( error ) => error.name === "SubmissionRefusedError" && assert.deepEqual( reasons( error ),
                [ [ versions.defective, "blocking" ], [ versions.conflicted, "conflict" ], [ versions.module, "released" ] ] ) === undefined );
        const second = await storeVersion( db(), { spec: "e-referral", kind: "module", number: "1.0.0", stage: "production", content: cleanModule( "e-referral", "1.0.0" ) } );
        await assert.rejects( submitRelease( db(), { versions: [ versions.other, second ], summary: SUMMARY, actor: ACTOR, now: NOW } ),
            ( error ) => assert.deepEqual( reasons( error ), [ [ second, "stage" ], [ second, "spec" ] ] ) === undefined );
    } );

    it( "says why a version cannot be submitted, by the rules a submission applies, and nothing for one that can", async () => {
        const rulesOf = async ( version ) => ( await submissionRefusals( db(), version ) ).map( ( reason ) => reason.rule );
        assert.deepEqual( await rulesOf( versions.defective ), [ "blocking" ] );
        assert.deepEqual( await rulesOf( versions.conflicted ), [ "conflict" ] );
        assert.deepEqual( await rulesOf( versions.module ), [ "released" ] );
        assert.deepEqual( await rulesOf( versions.other ), [] );
        await assert.rejects( submissionRefusals( db(), "no-such-version" ), RangeError );
    } );

    // A version in a returned release is resubmitted by submitRound, which has no `released` rule: it is asked of the release, and by the check the round applies.
    it( "says why a returned release cannot go back for another round, by the check submitRound applies", async () => {
        const mine = await developing( "e-resubmit", "module", cleanModule( "e-resubmit", null ) );
        const release = await submitRelease( db(), { versions: [ mine ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        const rulesOf = async () => ( await resubmissionRefusals( db(), release ) ).map( ( reason ) => reason.rule );
        const refusedBy = async () => ( await submitRound( db(), release, { actor: ACTOR, now: NOW } ).then( () => null, ( error ) => error.reasons.map( ( reason ) => reason.rule ) ) );
        assert.deepEqual( await rulesOf(), [ "open" ], "under review" );
        await db().run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release ] );
        assert.deepEqual( [ await submissionRefusals( db(), mine ).then( ( reasons ) => reasons.map( ( reason ) => reason.rule ) ), await rulesOf() ], [ [ "released" ], [] ],
            "the version is refused as released by a first submission, and not by a round" );
        await db().run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9001, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )", [ mine ] );
        await db().run( "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( 'c-resubmit', ?, 'element:P001:contents/lrn#1', ? )", [ mine, NOW.toISOString() ] );
        assert.deepEqual( await rulesOf(), [ "blocking", "conflict" ] );
        assert.deepEqual( await refusedBy(), [ "blocking", "conflict" ], "and the round is refused for the same rules" );
        await db().run( "DELETE FROM anomalies WHERE version_id = ?", [ mine ] );
        await db().run( "DELETE FROM conflicts WHERE id = 'c-resubmit'" );
        assert.deepEqual( await rulesOf(), [] );
        await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ release ] );
        await assert.rejects( resubmissionRefusals( db(), release ), TypeError );
        await assert.rejects( resubmissionRefusals( db(), "no-such-release" ), RangeError );
    } );

    // The round of a returned release holds every version in it, so a reason names the version it is about: the studio shows a version
    // only its own, and the others' apart, which a rule name alone would blur.
    it( "names the version each reason is about, in a returned release of two specs", async () => {
        const mine = await developing( "e-two-mine", "module", cleanModule( "e-two-mine", null ) );
        const theirs = await developing( "e-two-theirs", "module", cleanModule( "e-two-theirs", null ) );
        const release = await submitRelease( db(), { versions: [ mine, theirs ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        await db().run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release ] );
        assert.deepEqual( await resubmissionRefusals( db(), release ), [] );
        await db().run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9001, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )", [ theirs ] );
        await db().run( "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( 'c-two', ?, 'element:P001:contents/lrn#1', ? )", [ mine, NOW.toISOString() ] );
        // In the order the release's members are read, which no SQL here fixes: compared as sets of pairs (CodeRabbit on PR 11).
        const sorted = ( pairs ) => [ ...pairs ].sort( ( a, b ) => a.join( "|" ) < b.join( "|" ) ? -1 : a.join( "|" ) > b.join( "|" ) ? 1 : 0 );
        const reasons = sorted( ( await resubmissionRefusals( db(), release ) ).map( ( reason ) => [ reason.version, reason.rule ] ) );
        assert.deepEqual( reasons, sorted( [ [ mine, "conflict" ], [ theirs, "blocking" ] ] ), "each reason names its own version" );
        assert.deepEqual( await submitRound( db(), release, { actor: ACTOR, now: NOW } ).then( () => null, ( error ) => sorted( error.reasons.map( ( reason ) => [ reason.version, reason.rule ] ) ) ),
            reasons, "and the round is refused with the same" );
        // Out of the queues the later tests read.
        await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ release ] );
    } );

    // Two submissions at once both find the version free; under its lock only one may take it.
    it( "gives a version to one of two submissions made at once, and refuses the other", async () => {
        const free = await developing( "e-contested", "module", cleanModule( "e-contested", null ) );
        let first;
        await assert.rejects( submitRelease( interleaved( db(), async () => {
            first = await submitRelease( db(), { versions: [ free ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        } ), { versions: [ free ], summary: SUMMARY, actor: ACTOR, now: NOW } ),
        ( error ) => error.name === "SubmissionRefusedError" && assert.deepEqual( reasons( error ), [ [ free, "released" ] ] ) === undefined );
        assert.equal( ( await db().get( "SELECT release_id FROM versions WHERE id = ?", [ free ] ) ).release_id, first );
        await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ first ] );
    } );

    it( "lists the approver's queue and the releases returned to an editor", async () => {
        assert.deepEqual( ( await listReleases( db(), { status: "review" } ) ).map( ( release ) => release.id ), [ versions.release ] );
        // Returned by the approver, as Task 5's returnRelease does.
        await db().run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ versions.release ] );
        await db().run( "UPDATE rounds SET decision = 'returned', decided_by = ?, decided_at = ? WHERE release_id = ?", [ APPROVER, NOW.toISOString(), versions.release ] );
        assert.deepEqual( ( await listReleases( db(), { status: "returned", submittedBy: ACTOR } ) ).map( ( release ) => release.id ), [ versions.release ] );
        assert.deepEqual( await listReleases( db(), { status: "returned", submittedBy: "someone@example.test" } ), [] );
        assert.deepEqual( await listReleases( db(), { status: "review" } ), [] );
    } );

    it( "submits another round of a returned release, and refuses one with nothing new for an accepted release", async () => {
        await applyEdits( db(), store, versions.module, [ await anEdit( versions.module ) ], BY_EDITOR );
        assert.equal( await submitRound( db(), versions.release, { actor: ACTOR, now: NOW } ), 2 );
        const loaded = await loadRelease( db(), versions.release );
        assert.deepEqual( [ loaded.status, loaded.rounds.map( ( round ) => round.number ) ], [ "review", [ 1, 2 ] ] );
        await assert.rejects( submitRound( db(), versions.release, { actor: ACTOR, now: NOW } ),
            ( error ) => error.name === "SubmissionRefusedError" && error.reasons[ 0 ].rule === "open" );
        // Accepted, with nothing pending in implementation and nothing added: there is nothing to review.
        await db().run( "UPDATE releases SET status = 'accepted' WHERE id = ?", [ versions.release ] );
        await db().run( "UPDATE versions SET stage = 'implementation', number = '1.0.0', approved_hash = content_hash WHERE id = ?", [ versions.list ] );
        await db().run( "UPDATE versions SET stage = 'implementation', number = '1.0.0', approved_hash = content_hash WHERE id = ?", [ versions.module ] );
        await assert.rejects( submitRound( db(), versions.release, { actor: ACTOR, now: NOW } ),
            ( error ) => error.name === "SubmissionRefusedError" && error.reasons[ 0 ].rule === "nothing" );
    } );

    // The studio's release screens read this, never the versions' content, which for a code list of 39,005 items is heavy.
    it( "gives a release's overview without any version's content, with the same rounds, comments and events", async () => {
        // A release of its own: the earlier tests left theirs in states only their own shortcuts reach.
        const mine = await developing( "e-overview", "module", cleanModule( "e-overview", null ) );
        const list = await developing( "CL012", "code-list", codeListVersion( "CL012", [ "1", "2" ], null ) );
        const release = await submitRelease( db(), { versions: [ mine, list ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        await db().run( "INSERT INTO conflicts ( id, version_id, item_key, created_at ) VALUES ( 'c-overview', ?, 'element:P001:contents/lrn#1', ? )", [ mine, NOW.toISOString() ] );
        const comments = ( await db().get( "SELECT id FROM rounds WHERE release_id = ? AND round_no = 1", [ release ] ) ).id;
        await db().run( "INSERT INTO comments ( id, round_id, comment_no, version_id, target, text, author, created_at ) VALUES ( 'cm-1', ?, 1, ?, NULL, 'Бележка', ?, ? )",
            [ comments, mine, APPROVER, NOW.toISOString() ] );
        const queries = [];
        const spy = { dialect: db().dialect, all: ( sql, params ) => ( queries.push( sql ), db().all( sql, params ) ), get: ( sql, params ) => ( queries.push( sql ), db().get( sql, params ) ),
            run: ( sql, params ) => db().run( sql, params ), batch: ( statements ) => db().batch( statements ), close: () => db().close() };
        const overview = await releaseOverview( spy, release );
        const full = await loadRelease( db(), release );
        assert.deepEqual( [ overview.id, overview.status, overview.summary, overview.noticeDays, overview.plannedOn, overview.createdAt ],
            [ full.id, full.status, full.summary, full.noticeDays, full.plannedOn, full.createdAt ] );
        assert.deepEqual( overview.rounds, full.rounds );
        assert.ok( overview.rounds[ 0 ].comments.length > 0 && overview.rounds[ 0 ].versions.length > 0 );
        assert.deepEqual( overview.events, full.events );
        const byId = ( list ) => [ ...list ].sort( ( a, b ) => a.id < b.id ? -1 : 1 );
        assert.deepEqual( byId( overview.versions ), byId( full.versions.map( ( version ) => ( { id: version.id, spec: version.spec, kind: version.kind, number: version.number,
            stage: version.stage, anomalies: { blocking: version.anomalies.filter( ( anomaly ) => anomaly.level === "blocking" ).length,
                warning: version.anomalies.filter( ( anomaly ) => anomaly.level === "warning" ).length }, conflicts: version.id === mine ? 1 : 0 } ) ) ) );
        // No version's content is read, and each table is read once however many versions the release holds.
        assert.ok( !queries.some( ( sql ) => /\b(items|approved_items)\b/.test( sql ) ), queries.join( "\n" ) );
        assert.equal( new Set( queries ).size, queries.length, queries.join( "\n" ) );
        assert.equal( await releaseOverview( db(), "no-such-release" ), null );
    } );

    // The studio's list of releases says how many comments the last round has, and its release screen names the spec of every version a
    // round held or a comment is on: a version withdrawn since is no longer among the release's versions, which alone said its spec.
    it( "counts the last round's comments, and names the spec of each version a round held or a comment is on, one withdrawn since included", async () => {
        const mine = await developing( "e-counted", "module", cleanModule( "e-counted", null ) );
        const list = await developing( "CL013", "code-list", codeListVersion( "CL013", [ "1", "2" ], null ) );
        const release = await submitRelease( db(), { versions: [ mine, list ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        const counted = async () => ( await listReleases( db() ) ).find( ( one ) => one.id === release ).round;
        assert.deepEqual( [ ( await counted() ).number, ( await counted() ).comments ], [ 1, 0 ], "none while under review" );
        await returnRelease( db(), release, { comments: [ { text: "Към изданието." }, { version: list, text: "Към списъка." } ], actor: APPROVER, now: NOW } );
        assert.deepEqual( [ ( await counted() ).decision, ( await counted() ).comments ], [ "returned", 2 ] );
        await withdrawVersion( db(), list, BY_EDITOR );
        for ( const read of [ releaseOverview, loadRelease ] ) {
            const [ round ] = ( await read( db(), release ) ).rounds;
            assert.deepEqual( round.versions.map( ( one ) => [ one.version, one.spec ] ).sort(), [ [ mine, "e-counted" ], [ list, "CL013" ] ].sort(), read.name );
            assert.deepEqual( round.comments.map( ( one ) => [ one.version, one.spec ] ), [ [ null, null ], [ list, "CL013" ] ], read.name );
            // An event names its version's spec too, which a screen hiding another's spec reads (CodeRabbit on PR 11).
            assert.deepEqual( ( await read( db(), release ) ).events.map( ( one ) => [ one.event, one.version, one.spec ] ),
                [ [ "submitted", null, null ], [ "returned", null, null ], [ "withdrawn", list, "CL013" ] ], read.name );
        }
        assert.deepEqual( ( await releaseOverview( db(), release ) ).versions.map( ( one ) => one.spec ), [ "e-counted" ], "the list has left the release" );
        await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ release ] );
    } );

    // A version withdrawn between the round's read of the release's members and its batch was still taken into the round, which went under
    // review holding a version no longer in the release (CodeRabbit on PR 11, releases.js:152).
    it( "keeps a version withdrawn meanwhile out of the round it submits", async () => {
        const mine = await developing( "e-round-mine", "module", cleanModule( "e-round-mine", null ) );
        const theirs = await developing( "e-round-theirs", "module", cleanModule( "e-round-theirs", null ) );
        const release = await submitRelease( db(), { versions: [ mine, theirs ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        await returnRelease( db(), release, { comments: [ { text: "Към изданието." } ], actor: APPROVER, now: NOW } );
        assert.equal( await submitRound( interleaved( db(), () => withdrawVersion( db(), theirs, BY_EDITOR ) ), release, { actor: ACTOR, now: NOW } ), 2 );
        assert.equal( ( await db().get( "SELECT release_id FROM versions WHERE id = ?", [ theirs ] ) ).release_id, null, "withdrawn" );
        const [ , second ] = ( await loadRelease( db(), release ) ).rounds;
        assert.deepEqual( second.versions.map( ( one ) => one.version ), [ mine ], "the round holds only what is in the release" );
        // Out of the queues the later tests read.
        await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ release ] );
    } );

    // A returned release of two fresh versions, as an editor withdraws from it.
    const returnedPair = async ( prefix ) => {
        const mine = await developing( `${ prefix }-mine`, "module", cleanModule( `${ prefix }-mine`, null ) );
        const theirs = await developing( `${ prefix }-theirs`, "module", cleanModule( `${ prefix }-theirs`, null ) );
        const release = await submitRelease( db(), { versions: [ mine, theirs ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        await returnRelease( db(), release, { comments: [ { text: "Към изданието." } ], actor: APPROVER, now: NOW } );
        return { release, mine, theirs };
    };
    const statusOf = async ( release ) => ( await db().get( "SELECT status FROM releases WHERE id = ?", [ release ] ) ).status;
    const releaseOfVersion = async ( version ) => ( await db().get( "SELECT release_id FROM versions WHERE id = ?", [ version ] ) ).release_id;

    // The studio asks whether a withdrawal leaves the release, or abandons it as the last version, from what it read. Another editor's withdrawal
    // in between made a withdrawal confirmed as leaving the release abandon it, which cannot be undone (CodeRabbit on PR 11, studio.js:1966).
    it( "refuses a withdrawal whose consequence is no longer the one confirmed, before the batch and in it", async () => {
        const first = await returnedPair( "e-confirmed" );
        await withdrawVersion( db(), first.theirs, BY_EDITOR );
        await assert.rejects( withdrawVersion( db(), first.mine, { release: first.release, abandons: false, ...BY_EDITOR } ),
            { name: "WithdrawalChangedError", reason: "abandons" } );
        assert.deepEqual( [ await statusOf( first.release ), await releaseOfVersion( first.mine ) ], [ "returned", first.release ], "nothing written" );
        assert.deepEqual( await withdrawVersion( db(), first.mine, { release: first.release, abandons: true, ...BY_EDITOR } ), { abandoned: true }, "confirmed as it is" );
        assert.equal( await statusOf( first.release ), "abandoned" );
        // The other editor's withdrawal lands between this one's read and its batch: refused in the batch, read again, and refused by name.
        const second = await returnedPair( "e-confirmed-raced" );
        await assert.rejects( withdrawVersion( interleaved( db(), () => withdrawVersion( db(), second.theirs, BY_EDITOR ) ), second.mine,
            { release: second.release, abandons: false, ...BY_EDITOR } ), { name: "WithdrawalChangedError", reason: "abandons" } );
        assert.deepEqual( [ await statusOf( second.release ), await releaseOfVersion( second.mine ) ], [ "returned", second.release ], "nothing written" );
        // Confirmed as abandoning, with another version left: refused too, since the release would stay.
        const third = await returnedPair( "e-confirmed-stays" );
        await assert.rejects( withdrawVersion( db(), third.mine, { release: third.release, abandons: true, ...BY_EDITOR } ), { name: "WithdrawalChangedError", reason: "abandons" } );
        assert.deepEqual( await withdrawVersion( db(), third.mine, { release: third.release, abandons: false, ...BY_EDITOR } ), { abandoned: false } );
        await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ third.release ] );
    } );

    // The studio authorises a withdrawal on the release it reads, and the data layer found the version's release again for itself: a version
    // that had moved to another release since was withdrawn from that one, which nobody had authorised (CodeRabbit on PR 11, roles.js:209).
    it( "withdraws a version only from the release named, never from one it has moved to since", async () => {
        const pair = await returnedPair( "e-moved" );
        await withdrawVersion( db(), pair.mine, BY_EDITOR );
        const elsewhere = await submitRelease( db(), { versions: [ pair.mine ], summary: SUMMARY, actor: ACTOR, now: NOW } );
        await returnRelease( db(), elsewhere, { comments: [ { text: "Към изданието." } ], actor: APPROVER, now: NOW } );
        await assert.rejects( withdrawVersion( db(), pair.mine, { release: pair.release, abandons: false, ...BY_EDITOR } ), { name: "WithdrawalChangedError", reason: "release" } );
        assert.deepEqual( [ await releaseOfVersion( pair.mine ), await statusOf( elsewhere ) ], [ elsewhere, "returned" ], "still in the release it moved to" );
        for ( const release of [ pair.release, elsewhere ] ) {
            await db().run( "UPDATE releases SET status = 'abandoned' WHERE id = ?", [ release ] );
        }
    } );

    it( "counts a version's blocking and warning anomalies in the overview", async () => {
        const release = await putUnderReview( db, versions.defective );
        const anomalies = await loadAnomalies( db(), versions.defective );
        const expected = { blocking: anomalies.filter( ( a ) => a.level === "blocking" ).length, warning: anomalies.filter( ( a ) => a.level === "warning" ).length };
        assert.ok( expected.blocking > 0 );
        const [ version ] = ( await releaseOverview( db(), release ) ).versions;
        assert.deepEqual( [ version.id, version.anomalies, version.conflicts ], [ versions.defective, expected, 0 ] );
    } );
} );
