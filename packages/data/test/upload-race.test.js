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
 * An upload writes its content in one batch and checks it in the next (plan 9b's final review, I1). A submission that met
 * the version between the two read no anomaly at all, and one whose batch came after the check was let through by a hash
 * the check had not changed: either way the version went under review with a blocking anomaly (record §7.4). The version
 * is now blocked until its check lands, and a submission refuses in its own batch while any version of its round has a
 * blocking anomaly. Each interleaving is made deterministically, by holding one side's batch until the other's has run,
 * as Task 9's race test does, and every test runs on both databases.
 */

const { before, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { checkContent } = require( "@health-dev-portal/importer/check" );
const { migrateSchema } = require( "#schema" );
const { ensureSpec, loadAnomalies, loadVersion, storeVersion } = require( "#versions" );
const { memoryStore } = require( "#files" );
const { loadUpload, startDevelopment } = require( "#development" );
const { SubmissionRefusedError, submitRelease, submitRound } = require( "#releases" );
const { loadTargets } = require( "#targets" );
const { eachDatabase, followedBy, interleaved } = require( "./support/databases" );
const { BY_EDITOR, cleanModule, putUnderReview } = require( "./support/lifecycle" );

const FILE = Object.freeze( { name: "module.xlsx", size: 1234, sha256: "ab".repeat( 32 ) } );
const SUMMARY = Object.freeze( { bg: "Синтетично издание", en: "A synthetic release" } );

// The upload's content batch is the only one of its batches that writes an edit-log row: the check after it has no author.
const isContentWrite = ( statements ) => statements.some( ( one ) => one.sql.startsWith( "INSERT INTO edit_log" ) );
const blockingOf = async ( db, version ) => ( await loadAnomalies( db, version ) ).filter( ( anomaly ) => anomaly.level === "blocking" ).map( ( anomaly ) => anomaly.type );
const releaseOf = async ( db, version ) => ( await db.get( "SELECT r.id, r.status FROM versions v LEFT JOIN releases r ON r.id = v.release_id WHERE v.id = ?", [ version ] ) );
const settled = ( promise ) => promise.then( ( value ) => ( { value: value } ), ( error ) => ( { error: error } ) );

// What the ruling forbids, whatever the order: a version under review that holds a blocking anomaly.
const assertNotReviewedBlocked = async ( db, version ) => {
    const release = await releaseOf( db, version );
    const blocking = await blockingOf( db, version );
    assert.ok( !( release.status === "review" && blocking.length > 0 ), `under review with blocking anomalies: ${ blocking.join( ", " ) }` );
};

eachDatabase( "An upload against a submission", ( db ) => {

    const store = memoryStore();
    before( async () => {
        await migrateSchema( db() );
    } );

    // A module spec with a clean development version, which a submission lets through, and two reads of a file for it: one that names
    // a code list no spec defines, which its check finds blocking, and one that changes nothing. The blocked read is made as the
    // version's own check would make it, so that the check after the upload folds nothing back and leaves the content hash as it was:
    // a submission's stale guard, which checks only the hash, then cannot catch the race by itself.
    const uploadable = async ( spec ) => {
        await ensureSpec( db(), spec, "module" );
        await storeVersion( db(), { spec: spec, kind: "module", number: "1.0.0", stage: "production", content: cleanModule( spec, "1.0.0" ) } );
        const development = await startDevelopment( db(), store, spec );
        const content = ( await loadVersion( db(), development ) ).content;
        assert.deepEqual( await blockingOf( db(), development ), [], "clean before the upload" );
        const named = structuredClone( content );
        named.messages[ 0 ].elements[ 0 ].children[ 0 ].codeList = "CL999";
        const checked = checkContent( "module", named, await loadTargets( db(), store, development ) );
        assert.ok( checked.anomalies.some( ( anomaly ) => anomaly.type === "unknown-code-list" && anomaly.level === "blocking" ) );
        return {
            development: development,
            blocked: { version: { ...checked.content, version: null }, anomalies: [], readBlocking: false },
            unchanged: { version: { ...content, version: null }, anomalies: [], readBlocking: false }
        };
    };
    const submitAlone = ( on, version ) => submitRelease( on, { versions: [ version ], summary: SUMMARY, ...BY_EDITOR } );
    // A version in a release the approver returned: it goes back by `submitRound`.
    const returned = async ( version ) => {
        const release = await submitAlone( db(), version );
        await db().run( "UPDATE releases SET status = 'returned' WHERE id = ?", [ release ] );
        return release;
    };
    const refusedAsBlocking = ( outcome, version ) => {
        assert.ok( outcome.error instanceof SubmissionRefusedError, `refused, not ${ outcome.error ? outcome.error.message : `submitted as ${ outcome.value }` }` );
        assert.ok( outcome.error.reasons.some( ( reason ) => reason.version === version && reason.rule === "blocking" ), JSON.stringify( outcome.error.reasons ) );
    };

    it( "writes an upload's content with a blocking anomaly that says it is not checked yet, which its check replaces", async () => {
        const { development, blocked } = await uploadable( "e-sentinel" );
        let between = null;
        const watching = followedBy( db(), isContentWrite, async () => {
            between = await loadAnomalies( db(), development );
        } );
        await loadUpload( watching, store, "e-sentinel", blocked, { ...BY_EDITOR, file: FILE } );
        assert.deepEqual( between.map( ( anomaly ) => [ anomaly.type, anomaly.level ] ), [ [ "unchecked-content", "blocking" ] ], "between the content and its check" );
        const after = await loadAnomalies( db(), development );
        assert.ok( after.some( ( anomaly ) => anomaly.type === "unknown-code-list" ), "the check's own" );
        assert.ok( !after.some( ( anomaly ) => anomaly.type === "unchecked-content" ), "the sentinel is gone once the check lands" );
    } );

    // The submission runs whole between the upload's content and its check.
    it( "refuses a submission made between an upload's content and its check", async () => {
        const { development, blocked } = await uploadable( "e-between" );
        let outcome = null;
        const racing = followedBy( db(), isContentWrite, async () => {
            outcome = await settled( submitAlone( db(), development ) );
        } );
        await loadUpload( racing, store, "e-between", blocked, { ...BY_EDITOR, file: FILE } );
        refusedAsBlocking( outcome, development );
        assert.equal( ( await releaseOf( db(), development ) ).id, null, "in no release" );
        assert.deepEqual( await blockingOf( db(), development ), [ "unknown-code-list" ] );
    } );

    // The submission reads between the upload's content and its check, and sends its batch only once the check has committed.
    it( "refuses a submission whose read comes before an upload's check and whose batch comes after it", async () => {
        const { development, blocked } = await uploadable( "e-straddle" );
        let release = null;
        const rechecked = new Promise( ( resolve ) => {
            release = resolve;
        } );
        let ready = null;
        const batchReady = new Promise( ( resolve ) => {
            ready = resolve;
        } );
        const holding = { ...interleaved( db(), null ), batch: async ( statements ) => {
            ready();
            await rechecked;
            return db().batch( statements );
        } };
        let phase = "content";
        let submitting = null;
        const racing = { ...interleaved( db(), null ), batch: async ( statements ) => {
            const result = await db().batch( statements );
            if ( phase === "content" && isContentWrite( statements ) ) {
                phase = "check";
                submitting = settled( submitAlone( holding, development ) );
                // Until the submission has read and holds its batch, or has been refused on its read.
                await Promise.race( [ batchReady, submitting ] );
            } else if ( phase === "check" ) {
                phase = "done";
                release();
            }
            return result;
        } };
        await loadUpload( racing, store, "e-straddle", blocked, { ...BY_EDITOR, file: FILE } );
        release();
        refusedAsBlocking( await submitting, development );
        await assertNotReviewedBlocked( db(), development );
        assert.equal( ( await releaseOf( db(), development ) ).id, null );
    } );

    // The submission reads before the upload writes anything, and sends its batch between the upload's content and its check. The file
    // changes nothing, so the content hash the submission read is still the version's: only the guard on blocking anomalies, inside the
    // submission's own batch, sees what the upload wrote.
    it( "refuses, in its own batch, a submission whose read comes before an upload and whose batch comes before the upload's check", async () => {
        const { development, unchanged } = await uploadable( "e-inside" );
        let uploading = null;
        let resume = null;
        const submitted = new Promise( ( resolve ) => {
            resume = resolve;
        } );
        let wrote = null;
        const written = new Promise( ( resolve ) => {
            wrote = resolve;
        } );
        let held = false;
        const loading = { ...interleaved( db(), null ), batch: async ( statements ) => {
            const result = await db().batch( statements );
            if ( !held && isContentWrite( statements ) ) {
                held = true;
                wrote();
                // The check waits until the submission has settled, its retry included: a check landing first would hide the race.
                await submitted;
            }
            return result;
        } };
        let first = true;
        const submitting = { ...interleaved( db(), null ), batch: async ( statements ) => {
            if ( first ) {
                first = false;
                uploading = settled( loadUpload( loading, store, "e-inside", unchanged, { ...BY_EDITOR, file: FILE } ) );
                await Promise.race( [ written, uploading ] );
            }
            return db().batch( statements );
        } };
        const outcome = await settled( submitAlone( submitting, development ) );
        resume();
        const upload = await uploading;
        assert.equal( upload.error, undefined, `the upload lands: ${ upload.error && upload.error.message }` );
        refusedAsBlocking( outcome, development );
        await assertNotReviewedBlocked( db(), development );
        assert.deepEqual( await blockingOf( db(), development ), [], "the check found nothing blocking" );
    } );

    it( "refuses a returned release's next round made between an upload's content and its check", async () => {
        const { development, blocked } = await uploadable( "e-round" );
        const release = await returned( development );
        let outcome = null;
        const racing = followedBy( db(), isContentWrite, async () => {
            outcome = await settled( submitRound( db(), release, { ...BY_EDITOR } ) );
        } );
        await loadUpload( racing, store, "e-round", blocked, { ...BY_EDITOR, file: FILE } );
        refusedAsBlocking( outcome, development );
        assert.equal( ( await releaseOf( db(), development ) ).status, "returned" );
        assert.deepEqual( await blockingOf( db(), development ), [ "unknown-code-list" ] );
    } );

    it( "refuses, in its own batch, a round whose read comes before an upload and whose batch comes before the upload's check", async () => {
        const { development, unchanged } = await uploadable( "e-round-inside" );
        const release = await returned( development );
        let uploading = null;
        let resume = null;
        const submitted = new Promise( ( resolve ) => {
            resume = resolve;
        } );
        let wrote = null;
        const written = new Promise( ( resolve ) => {
            wrote = resolve;
        } );
        let held = false;
        const loading = { ...interleaved( db(), null ), batch: async ( statements ) => {
            const result = await db().batch( statements );
            if ( !held && isContentWrite( statements ) ) {
                held = true;
                wrote();
                await submitted;
            }
            return result;
        } };
        let first = true;
        const submitting = { ...interleaved( db(), null ), batch: async ( statements ) => {
            if ( first ) {
                first = false;
                uploading = settled( loadUpload( loading, store, "e-round-inside", unchanged, { ...BY_EDITOR, file: FILE } ) );
                await Promise.race( [ written, uploading ] );
            }
            return db().batch( statements );
        } };
        const outcome = await settled( submitRound( submitting, release, { ...BY_EDITOR } ) );
        resume();
        const upload = await uploading;
        assert.equal( upload.error, undefined, `the upload lands: ${ upload.error && upload.error.message }` );
        refusedAsBlocking( outcome, development );
        assert.equal( ( await releaseOf( db(), development ) ).status, "returned" );
        await assertNotReviewedBlocked( db(), development );
    } );

    // Whatever put the version under review between the content and its check, the check does not write over what the approver reviews.
    // The submissions above can no longer get there; the guard holds without them.
    it( "does not write an upload's check over a version that went under review meanwhile", async () => {
        const { development, blocked } = await uploadable( "e-late" );
        let between = null;
        const racing = followedBy( db(), isContentWrite, async () => {
            await putUnderReview( db, development );
            between = await loadAnomalies( db(), development );
        } );
        await assert.rejects( loadUpload( racing, store, "e-late", blocked, { ...BY_EDITOR, file: FILE } ), { name: "UnderReviewError" } );
        assert.deepEqual( await loadAnomalies( db(), development ), between, "the anomalies are as the review found them" );
    } );
} );
