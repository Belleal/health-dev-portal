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
 * Releases as an editor sees and moves them (plan 9b, Task 8): the releases a person may see, one release with its versions, its
 * rounds, their comments and the changelogs they were submitted with, and the editor's three writes: submitting development versions
 * as a new release, sending a returned release back as a new round, and withdrawing a version from it. Who sees a release is decided
 * by `canSeeRelease`, and who acts on it by `editsRelease`, never by the session's limit read directly. Whether a release can go back
 * is the data layer's own check, so that no rule is kept here; a refusal lists every reason it gives.
 */

const exceptions = require( "@ti-engine/core/exceptions" );
const { listDevelopment } = require( "@health-dev-portal/data/development" );
const { SubmissionRefusedError, listReleases, releaseOverview, resubmissionRefusals, submitRelease, submitRound, withdrawVersion } = require( "@health-dev-portal/data/releases" );
const { RELEASE_STATUS, STAGE } = require( "@health-dev-portal/spec-model/kinds" );
const { specName } = require( "#spec-names" );
const { changelogEntryOf } = require( "#studio/development" );
const catalogue = require( "#studio/labels" );
const { namesOf } = require( "#studio/people" );
const { refusalOf, refuse } = require( "#studio/refusals" );
const { canSeeRelease, canSeeSpec, editsRelease, requireDevelopmentReader, requireEditor, requireReleaseOf, requireSpecOf } = require( "#studio/roles" );
const { formatSofia } = require( "#studio/sofia-time" );

const isObject = ( value ) => value !== null && typeof value === "object" && !Array.isArray( value );
const hasOnly = ( object, keys ) => Object.keys( object ).every( ( key ) => keys.includes( key ) );
// PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021): an ID or a text with one is refused here with a label, where the database would
// answer a 500. SQLite takes it, which is why only a test of the body pins it on both.
const isText = ( value ) => typeof value === "string" && !value.includes( "\u0000" );
const isId = ( value ) => isText( value ) && value !== "";
// How many entries of one version's changelog a round shows: a whole list's change is thousands, which the screen would hold the page to
// draw, and the first ones already say what was submitted. `total` says how many there are.
const ENTRIES_SHOWN = 200;

const languageOf = ( language ) => language === "en" ? "en" : "bg";
// A person by the name the studio knows them by; an actor with no row, as the seed's history has, as it was stored.
const nameOf = ( names, actor ) => ( actor === null || actor === undefined ) ? null : ( names.get( actor ) || actor );
const actorOf = ( session ) => ( session.studio && session.studio.key ) || "";
const lastRoundOf = ( overview ) => overview.rounds.length > 0 ? overview.rounds[ overview.rounds.length - 1 ] : null;
const forbidden = () => exceptions.raise( exceptions.exceptionCode.E_SEC_UNAUTHORIZED_ACCESS, null, exceptions.httpCode.C_403 );
const isLabel = ( key ) => key.split( "." ).reduce( ( node, part ) => ( isObject( node ) ? node[ part ] : undefined ), catalogue ) !== undefined;

/**
 * The reasons a submission or a round is refused for, as a screen lists them: each with the version it is on, that version's spec where
 * the person may see it, and the label to say it by. A reason on a version they may see is said as the Development screen says a
 * version's own (`studio.development.blocker.<rule>`), one on a version they may not see as another version's of the release, which
 * names no spec (`studio.development.blocker-elsewhere.<rule>`), and one on the release as a whole, or with no such label, by the
 * refusal's own (`studio.refused.submit.<rule>`).
 *
 * @method
 * @param {Object} session
 * @param {Array<{version: string|null, rule: string}>} reasons As `SubmissionRefusedError` or `resubmissionRefusals` give them.
 * @param {Map<string, string>} specs Each version's spec, by version ID.
 * @returns {Array<{version: string|null, spec: string|null, rule: string, label: string}>} In the order given.
 * @public
 */
module.exports.reasonsFor = ( session, reasons, specs ) => reasons.map( ( reason ) => {
    const spec = reason.version === null ? null : ( specs.get( reason.version ) || null );
    const seen = spec !== null && canSeeSpec( session, spec );
    const own = `studio.development.${ seen ? "blocker" : "blocker-elsewhere" }.${ reason.rule }`;
    return { version: reason.version, spec: seen ? spec : null, rule: reason.rule, label: reason.version !== null && isLabel( own ) ? own : `studio.refused.submit.${ reason.rule }` };
} );

// A submission or a round refused: the first rule's label as the notification says it, as `refusalOf` gives it, with every reason beside it.
const refusedSubmission = ( session, error, specs ) => refuse( `studio.refused.submit.${ error.reasons[ 0 ].rule }`, exceptions.httpCode.C_422,
    { reasons: module.exports.reasonsFor( session, error.reasons, specs ) } );

// What a comment on an item or a changelog entry is about, in words: an entry by what it concerns, else by the start of its text, and an
// item by its key. A comment on the release or a whole version is about nothing narrower.
const targetTextOf = ( target, entries ) => {
    if ( target === null ) {
        return null;
    }
    if ( !target.startsWith( "changelog:" ) ) {
        return target;
    }
    const entry = entries.get( target.slice( "changelog:".length ) );
    if ( !entry ) {
        return target.slice( "changelog:".length );
    }
    return entry.target_kind ? `${ entry.target_kind } ${ entry.target_identity || "" }`.trim() : String( entry.text_bg || entry.text_en || entry.id ).slice( 0, 80 );
};

// One round as the release screen shows it: who submitted and decided it, when, its comments and the changelog each version went with.
// A version whose spec the person may not see is left out, comments on it with it: it is another person's spec.
const roundOf = ( session, round, names, language ) => {
    const changelogs = round.versions.filter( ( one ) => canSeeSpec( session, one.spec ) );
    const entries = new Map( changelogs.flatMap( ( one ) => one.changelog.map( ( entry ) => [ entry.id, entry ] ) ) );
    return {
        number: round.number,
        submittedBy: nameOf( names, round.submittedBy ),
        submittedAt: round.submittedAt,
        submittedAtText: formatSofia( round.submittedAt, language, { time: true } ),
        decision: round.decision,
        decidedBy: nameOf( names, round.decidedBy ),
        decidedAt: round.decidedAt,
        decidedAtText: round.decidedAt === null ? "" : formatSofia( round.decidedAt, language, { time: true } ),
        comments: round.comments.filter( ( one ) => one.spec === null || canSeeSpec( session, one.spec ) ).map( ( one ) => ( {
            id: one.id,
            number: one.number,
            author: nameOf( names, one.author ),
            at: one.at,
            atText: formatSofia( one.at, language, { time: true } ),
            text: one.text,
            version: one.version,
            spec: one.spec,
            name: one.spec === null ? null : specName( one.spec, language ),
            target: one.target,
            targetText: targetTextOf( one.target, entries )
        } ) ),
        changelogs: changelogs.map( ( one ) => ( { version: one.version, spec: one.spec, name: specName( one.spec, language ), total: one.changelog.length,
            entries: one.changelog.slice( 0, ENTRIES_SHOWN ).map( changelogEntryOf ) } ) )
    };
};

/**
 * The Releases screen's list: every release the person may see, those returned to them first, then the others, each part newest
 * first. Each has its status, its summary, its versions and its last round: who submitted it and when, the decision and how many
 * comments it has. A limited editor sees a release whose every spec is theirs, and an empty one whose last round they submitted.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {string} [language] The screen's language, for the specs' names, the times and `summaryText`; Bulgarian without one.
 * @returns {Promise<{releases: Array<{id: string, status: string, summary: {bg: (string|null), en: (string|null)}, summaryText: string, summaryLanguage: string, plannedOn: (string|null),
 *     versions: Array<{id: string, spec: string, name: string, number: (string|null), stage: string}>, round: ({number: number, submittedBy: string, submittedAt: string,
 *     submittedAtText: string, decision: (string|null), comments: number}|null), returnedToMe: boolean}>}>} `returnedToMe` is a release returned whose last round
 *     the person submitted; `summaryLanguage` is the language `summaryText` is in.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session is an editor's, a reader's or an approver's.
 * @public
 */
module.exports.releasesView = async ( db, session, language = "bg" ) => {
    requireDevelopmentReader( session );
    const lang = languageOf( language );
    const key = actorOf( session );
    const [ listed, names ] = await Promise.all( [ listReleases( db ), namesOf( db ) ] );
    // `listReleases` gives the oldest submission first; the newest is what a person looks for.
    const shown = listed.filter( ( release ) => canSeeRelease( session, release, { submittedBy: release.round && release.round.submittedBy } ) ).reverse();
    const mine = ( release ) => key !== "" && release.status === RELEASE_STATUS.RETURNED && release.round !== null && release.round.submittedBy === key;
    const other = lang === "bg" ? "en" : "bg";
    // The summary in the screen's language, else in the one it has: a release from before both were required may have one only. Which it
    // is goes with it, so that the screen marks it and a screen reader reads it in its own language (WCAG 3.1.2).
    const summaryLanguage = ( summary ) => summary[ lang ] ? lang : ( summary[ other ] ? other : lang );
    return {
        releases: [ ...shown.filter( mine ), ...shown.filter( ( release ) => !mine( release ) ) ].map( ( release ) => ( {
            id: release.id,
            status: release.status,
            summary: release.summary,
            summaryText: release.summary[ summaryLanguage( release.summary ) ] || "",
            summaryLanguage: summaryLanguage( release.summary ),
            plannedOn: release.plannedOn,
            versions: release.versions.map( ( one ) => ( { id: one.id, spec: one.spec, name: specName( one.spec, lang ), number: one.number, stage: one.stage } ) ),
            round: release.round === null ? null : { number: release.round.number, submittedBy: nameOf( names, release.round.submittedBy ), submittedAt: release.round.submittedAt,
                submittedAtText: formatSofia( release.round.submittedAt, lang, { time: true } ), decision: release.round.decision, comments: release.round.comments },
            returnedToMe: mine( release )
        } ) )
    };
};

/**
 * One release as its screen shows it: `releaseOverview`, with display names for actors and Sofia times, the changelogs as submitted,
 * and the editor's actions as booleans. `editable` is whether the person acts on it as its editor and it is not abandoned;
 * `canResubmit` whether it may go back for review now, a returned release let through by `submitRound`'s own check, whose reasons are
 * `reasons` when it may not; a version's `canWithdraw` whether it may be taken out now, and `abandons` whether that would leave the
 * release empty, which abandons it.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {string} id The release's ID.
 * @param {string} [language] The screen's language; Bulgarian without one.
 * @returns {Promise<Object>} `{ id, status, summary, noticeDays, plannedOn, createdAt, createdAtText, editable, canResubmit, reasons, versions, rounds, events }`.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) for a person who reads no release, or not this one; `E_WEB_INVALID_REQUEST_BODY` 422
 *     `studio.refused.no-release` with no ID, and 404 with it for a release that is none.
 * @public
 */
module.exports.releaseView = async ( db, session, id, language = "bg" ) => {
    requireDevelopmentReader( session );
    if ( !isId( id ) ) {
        throw refuse( "studio.refused.no-release" );
    }
    const overview = await releaseOverview( db, id );
    if ( overview === null ) {
        throw refuse( "studio.refused.no-release", exceptions.httpCode.C_404 );
    }
    const last = lastRoundOf( overview );
    if ( !canSeeRelease( session, overview, { submittedBy: last && last.submittedBy } ) ) {
        throw forbidden();
    }
    const lang = languageOf( language );
    const names = await namesOf( db );
    const editable = editsRelease( session, overview ) && overview.status !== RELEASE_STATUS.ABANDONED;
    // The editor's actions are a returned release's (design §6.2): under review it is the approver's, and an accepted one has nothing an
    // editor sends back from this screen. Only its editor asks, since the check reads every version's anomalies.
    const asks = editable && overview.status === RELEASE_STATUS.RETURNED;
    let refusals = [];
    if ( asks ) {
        try {
            refusals = await resubmissionRefusals( db, id );
        } catch ( error ) {
            // Abandoned since the overview was read: said by name, never a 500.
            throw refusalOf( error );
        }
    }
    const specs = new Map( overview.versions.map( ( one ) => [ one.id, one.spec ] ) );
    // `withdrawVersion` abandons the release when no version but a retired one is left in it.
    const othersLeft = ( version ) => overview.versions.some( ( one ) => one.id !== version.id && one.stage !== STAGE.RETIRED );
    return {
        id: overview.id,
        status: overview.status,
        summary: overview.summary,
        noticeDays: overview.noticeDays,
        plannedOn: overview.plannedOn,
        createdAt: overview.createdAt,
        createdAtText: formatSofia( overview.createdAt, lang, { time: true } ),
        editable: editable,
        canResubmit: asks && refusals.length === 0,
        reasons: module.exports.reasonsFor( session, refusals, specs ),
        versions: overview.versions.map( ( one ) => ( { id: one.id, spec: one.spec, name: specName( one.spec, lang ), kind: one.kind, number: one.number, stage: one.stage,
            anomalies: one.anomalies, conflicts: one.conflicts, canWithdraw: asks && one.stage === STAGE.DEVELOPMENT, abandons: !othersLeft( one ) } ) ),
        rounds: overview.rounds.map( ( round ) => roundOf( session, round, names, lang ) ),
        // An event on a version whose spec the person may not see is left out, as the rounds leave out its changelog and comments: shown, a
        // withdrawal gave a limited editor another spec's version, who withdrew it and when (CodeRabbit on PR 11).
        events: overview.events.filter( ( event ) => event.version === null || canSeeSpec( session, event.spec ) ).map( ( event ) => ( { number: event.number,
            event: event.event, actor: nameOf( names, event.actor ), at: event.at, atText: formatSofia( event.at, lang, { time: true } ), version: event.version } ) )
    };
};

// The body of a submission, checked for the shape the screen sends and rebuilt from the fields it knows, so that nothing else reaches the
// data layer, whose shape errors are `TypeError`s that `refusalOf` leaves a 500 on purpose.
const submissionBody = ( params ) => {
    if ( !isObject( params ) || !hasOnly( params, [ "versions", "summary" ] ) || !Array.isArray( params.versions ) ) {
        throw refuse( "studio.refused.bad-submit-body" );
    }
    if ( params.versions.length === 0 ) {
        throw refuse( "studio.refused.release-empty" );
    }
    if ( !params.versions.every( isId ) || new Set( params.versions ).size !== params.versions.length ) {
        throw refuse( "studio.refused.bad-submit-body" );
    }
    const summary = ( params.summary === undefined || params.summary === null ) ? {} : params.summary;
    if ( !isObject( summary ) || !hasOnly( summary, [ "bg", "en" ] ) || ![ summary.bg, summary.en ].every( ( text ) => text === undefined || text === null || isText( text ) ) ) {
        throw refuse( "studio.refused.bad-submit-body" );
    }
    // Both languages: the summary is what the approver and, once published, the public read of the release.
    if ( ![ summary.bg, summary.en ].every( ( text ) => typeof text === "string" && text.trim() !== "" ) ) {
        throw refuse( "studio.refused.submit.summary" );
    }
    return { versions: [ ...params.versions ], summary: { bg: summary.bg, en: summary.en } };
};

/**
 * Submits development versions for review as one new release, with its summary in both languages, as the person.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {{versions: string[], summary: {bg: string, en: string}}} params The development versions' IDs, and the summary.
 * @returns {Promise<{release: string}>} The new release's ID.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session edits every version's spec; 422 `studio.refused.submit.summary`
 *     for a summary not in both languages, another `studio.refused.*` label for a body of another shape or an ID that is no development
 *     version (`submit.stage`), and `studio.refused.submit.<first rule>` with `data.reasons` listing every reason for a submission refused.
 * @public
 */
module.exports.submitVersions = async ( db, session, params ) => {
    requireEditor( session );
    const { versions, summary } = submissionBody( params );
    const development = await listDevelopment( db );
    const found = versions.map( ( id ) => development.find( ( one ) => one.version === id ) || null );
    // Every version's spec is the editor's before anything else is said of the versions.
    for ( const one of found.filter( ( version ) => version !== null ) ) {
        requireSpecOf( session, one.spec );
    }
    if ( found.includes( null ) ) {
        throw refuse( "studio.refused.submit.stage" );
    }
    try {
        return { release: await submitRelease( db, { versions: versions, summary: summary, actor: actorOf( session ), now: new Date() } ) };
    } catch ( error ) {
        throw error instanceof SubmissionRefusedError ? refusedSubmission( session, error, new Map( development.map( ( one ) => [ one.version, one.spec ] ) ) ) : refusalOf( error );
    }
};

/**
 * Sends a release back for review as its next round, with its editors' changes since it was returned, as the person.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {{release: string}} params The release's ID.
 * @returns {Promise<{round: number}>} The new round's number.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session acts on the release as its editor (`requireReleaseOf`); 422
 *     `studio.refused.bad-release-body` for a body of another shape, 404 `studio.refused.no-release` for a release that is none, and
 *     `studio.refused.submit.<first rule>` with `data.reasons` for a round refused.
 * @public
 */
module.exports.resubmitRelease = async ( db, session, params ) => {
    requireEditor( session );
    if ( !isObject( params ) || !hasOnly( params, [ "release" ] ) || !isId( params.release ) ) {
        throw refuse( "studio.refused.bad-release-body" );
    }
    const overview = await releaseOverview( db, params.release );
    if ( overview === null ) {
        throw refuse( "studio.refused.no-release", exceptions.httpCode.C_404 );
    }
    requireReleaseOf( session, overview );
    try {
        return { round: await submitRound( db, params.release, { actor: actorOf( session ), now: new Date() } ) };
    } catch ( error ) {
        throw error instanceof SubmissionRefusedError ? refusedSubmission( session, error, new Map( overview.versions.map( ( one ) => [ one.id, one.spec ] ) ) ) : refusalOf( error );
    }
};

/**
 * Takes a development version out of a release, as the person: the release they were asked about, with the consequence they confirmed,
 * whether it leaves the release with other versions or abandons it as its last. Both are held to the write under the release's lock, so
 * that the release authorised is the one written, and a question answered is the one that holds: found again by the version alone, a
 * version moved to another release since was withdrawn from that one, and another editor's withdrawal in between made one confirmed as
 * leaving the release abandon it (CodeRabbit on PR 11).
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {{version: string, release: string, abandons: boolean}} params The development version's ID, its release's, and whether the person
 *     was told that withdrawing it abandons the release, as the release's view said (`abandons`).
 * @returns {Promise<{release: string, abandoned: boolean}>} The release it left, and whether that release is abandoned now.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session acts on the release as its editor; 422
 *     `studio.refused.bad-withdraw-body` for a body of another shape, 404 `studio.refused.no-release` for a release that is none, 422
 *     `studio.refused.version-not-in-release` for a version that is no development version in a release, `studio.refused.under-review`
 *     while the release is with the approver, and 409 `studio.refused.withdraw-changed` when the version is in another release now or
 *     the consequence confirmed no longer holds; nothing is written then.
 * @public
 */
module.exports.withdrawFromRelease = async ( db, session, params ) => {
    requireEditor( session );
    if ( !isObject( params ) || !hasOnly( params, [ "version", "release", "abandons" ] ) || !isId( params.version ) || !isId( params.release )
        || typeof params.abandons !== "boolean" ) {
        throw refuse( "studio.refused.bad-withdraw-body" );
    }
    const overview = await releaseOverview( db, params.release );
    if ( overview === null ) {
        throw refuse( "studio.refused.no-release", exceptions.httpCode.C_404 );
    }
    requireReleaseOf( session, overview );
    try {
        const { abandoned } = await withdrawVersion( db, params.version, { release: params.release, abandons: params.abandons, actor: actorOf( session ),
            now: new Date() } );
        return { release: params.release, abandoned: abandoned };
    } catch ( error ) {
        throw refusalOf( error );
    }
};
