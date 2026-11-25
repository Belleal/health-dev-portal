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
 * The Development screen (plan 9b, Task 7): the development versions a person may see, one version's anomalies and
 * changelog, and the save of an editor's corrections to that changelog. Non-public versions are read through the data
 * layer's functions only, never through `published.js`, which is the public site's. Who sees a version is decided by
 * `canSeeSpec`, and who edits it by the editor's own specs, never by the session's limit read directly.
 */

const exceptions = require( "@ti-engine/core/exceptions" );
const { StaleEntryError, correctChangelog, loadEntries, loadEntryPage } = require( "@health-dev-portal/data/changelog" );
const { listConflicts } = require( "@health-dev-portal/data/carry" );
const { listDevelopment } = require( "@health-dev-portal/data/development" );
const { resubmissionRefusals, submissionRefusals } = require( "@health-dev-portal/data/releases" );
const { loadAnomalies } = require( "@health-dev-portal/data/versions" );
const { CHANGE_CATEGORY, RELEASE_STATUS } = require( "@health-dev-portal/spec-model/kinds" );
const { specName } = require( "#spec-names" );
const { namesOf } = require( "#studio/people" );
const { refusalOf, refuse } = require( "#studio/refusals" );
const { canSeeSpec, editorSpecsOf, isEditor, requireDevelopmentReader, requireEditor, requireSpecOf } = require( "#studio/roles" );
const { formatSofia } = require( "#studio/sofia-time" );

const CATEGORIES = Object.freeze( Object.values( CHANGE_CATEGORY ) );
const isObject = ( value ) => value !== null && typeof value === "object" && !Array.isArray( value );
// PostgreSQL's text cannot hold U+0000 (SQLSTATE 22021): a string with one is no value the studio may write, and meets a 422 here, where the
// database would answer a 500. SQLite takes it, which is why only a test of the body can pin it on both.
const isClean = ( value ) => typeof value === "string" && !value.includes( "\u0000" );
const isText = ( value ) => value === null || isClean( value );
// The largest value of the revision column on PostgreSQL (int4). A revision beyond it is no revision of any entry, and the database
// would refuse the save's guard with an error of its own, a 500, where SQLite answers it as stale: refused here, the same on both.
const MAX_REVISION = 2147483647;

/**
 * Whether a value is a revision a body may name: a whole number from 1 to the largest the revision columns hold on PostgreSQL (int4). A
 * changelog entry's and an item's revisions are both such columns, so the changelog's save and a conflict's choice check alike.
 *
 * @method
 * @param {*} value
 * @returns {boolean}
 * @public
 */
const isRevision = module.exports.isRevision = ( value ) => Number.isInteger( value ) && value >= 1 && value <= MAX_REVISION;
const isBlank = ( value ) => typeof value !== "string" || value.trim() === "";

/**
 * How many changelog entries the Development screen is given at a time. Drawn whole, a change to every entry of CL011 was 39,005
 * entries, each with a select, two text areas and a check box for an editor, on one screen (plan 9b's final review, I2); a hundred
 * is a page a person reads through and the screen draws at once.
 *
 * @type {number}
 * @public
 */
module.exports.ENTRIES_PAGE = 100;

// Where a page starts, as the query gives it: none is the first page, and anything else is a whole number written in digits, no larger than
// PostgreSQL's int4, the bound every integer a request carries is held to. Another value is refused, never read as 0 or passed on as text.
const offsetOf = ( value ) => {
    if ( value === undefined ) {
        return 0;
    }
    if ( typeof value !== "string" || !/^\d{1,10}$/.test( value ) || Number( value ) > MAX_REVISION ) {
        throw refuse( "studio.refused.bad-offset" );
    }
    return Number( value );
};

/**
 * A changelog entry as the studio's screens read it: the stored columns they show, and which of the two languages its text
 * lacks, so that a translation still to be written is marked and not mistaken for an entry that says nothing. `revision` is
 * what a save names, to be refused if the entry has changed since. The Development screen reads a version's entries by it,
 * and the release screen the entries a round was submitted with, which are the same stored columns.
 *
 * @method
 * @param {Object} entry An entry as `loadEntries` gives it, or as a round keeps it.
 * @returns {{id: string, revision: number, category: string, origin: string, target: ({kind: string, identity: string}|null), before: (string|null),
 *     after: (string|null), textBg: (string|null), textEn: (string|null), dropped: boolean, flagged: boolean, missing: string[]}}
 * @public
 */
const entryOf = module.exports.changelogEntryOf = ( entry ) => ( {
    id: entry.id,
    revision: entry.revision,
    category: entry.category,
    origin: entry.origin,
    target: entry.target_kind ? { kind: entry.target_kind, identity: entry.target_identity } : null,
    before: entry.before_value,
    after: entry.after_value,
    textBg: entry.text_bg,
    textEn: entry.text_en,
    dropped: entry.dropped,
    flagged: entry.flagged,
    missing: [ ...( isBlank( entry.text_bg ) ? [ "bg" ] : [] ), ...( isBlank( entry.text_en ) ? [ "en" ] : [] ) ]
} );

const rulesOf = ( refusals ) => [ ...new Set( refusals.map( ( refusal ) => refusal.rule ) ) ];

// Whether a version is with the approver: its changelog is what the approver reviews, so it is not corrected meanwhile.
const underReview = ( release ) => release !== null && release.status === RELEASE_STATUS.REVIEW;

/**
 * The Development screen's list: every development version the person may see, with its spec, its base, its release
 * status, its anomalies counted by level and its last upload (who, when in Sofia time, and the file's name).
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {string} [language] The screen's language, for the spec's name and the time; Bulgarian without one.
 * @returns {Promise<{submitter: boolean, versions: Array<{version: string, spec: string, name: string, kind: string, base: string|null, release: ({id: string, status: string}|null),
 *     anomalies: {blocking: number, warning: number}, lastUpload: ({by: string, atText: string, file: (string|null)}|null), submittable: boolean}>}>} In the order of
 *     the specs. `submitter` is whether the person submits at all, an editor; `submittable` whether they may submit the version now, as a release of
 *     its own or with others: of their own spec, in no release, and let through by `submitRelease`'s own check.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session is an editor's, a reader's or an approver's.
 * @public
 */
module.exports.developmentView = async ( db, session, language = "bg" ) => {
    requireDevelopmentReader( session );
    const lang = language === "en" ? "en" : "bg";
    const [ listed, names ] = await Promise.all( [ listDevelopment( db ), namesOf( db ) ] );
    const own = editorSpecsOf( session );
    const visible = listed.filter( ( one ) => canSeeSpec( session, one.spec ) );
    // A version in a release goes back with its release, by Resubmit; one in none goes in by Submit, when the data layer's own check finds no
    // rule against it. Only the person's own are asked: `editorSpecsOf` is none for anyone who is not an editor.
    const submittable = await Promise.all( visible.map( async ( one ) => one.release === null && ( own === null || own.includes( one.spec ) )
        && ( await submissionRefusals( db, one.version ) ).length === 0 ) );
    return {
        submitter: isEditor( session.user.roles ),
        versions: visible.map( ( one, index ) => ( {
            version: one.version,
            spec: one.spec,
            name: specName( one.spec, lang ),
            kind: one.kind,
            base: one.baseNumber,
            release: one.release,
            anomalies: one.anomalies,
            lastUpload: one.lastUpload === null ? null : {
                by: names.get( one.lastUpload.actor ) || one.lastUpload.actor,
                atText: formatSofia( one.lastUpload.at, lang, { time: true } ),
                file: one.lastUpload.file ? one.lastUpload.file.name : null
            },
            submittable: submittable[ index ]
        } ) )
    };
};

/**
 * One development version's screen: its anomalies, a page of its changelog entries each with the revision a save names, how many
 * entries there are and how many need attention, how many conflicts with approved changes are open, and whether it can be
 * submitted, and if not, by which rules.
 *
 * The changelog comes `ENTRIES_PAGE` entries at a time, in its own order, which is the order it is published in: never reordered, so
 * that a page is where the entry will stand. The counts are of the whole changelog: entries whose text lacks a language, and entries
 * flagged for checking.
 *
 * Whether it can be submitted is the data layer's own check: `submitRelease`'s for a version in no release, and `submitRound`'s
 * for one in a returned release. The rules are kept there and read here, so that none is copied into the portal.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {string} spec The spec whose development version is wanted.
 * @param {string} [language] The screen's language, for the spec's name; Bulgarian without one.
 * @param {string} [offset] How many entries the page passes over, in digits, as the query gives it; the first page without one.
 * @returns {Promise<{version: string, spec: string, name: string, kind: string, release: ({id: string, status: string}|null), editable: boolean,
 *     categories: string[], anomalies: Object[], entries: Object[], offset: number, pageSize: number, total: number, attention: {missing: number, flagged: number},
 *     conflicts: number, canSubmit: boolean, blockers: string[], elsewhere: string[]}>} `entries` are the page's, from `offset`, at most `pageSize`, of
 *     `total`. `editable` is whether this person may correct it now: an editor of the spec, and the version not under review. `blockers` names the
 *     rules (`released`, `blocking`, `conflict`, `open`, `nothing`) that keep it from being submitted, and `elsewhere` those that keep another
 *     version of its returned release out (`blocking`, `conflict`); both are none when `canSubmit`.
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) for a person who reads no development version, or not this spec's;
 *     `E_WEB_INVALID_REQUEST_BODY` 422 with no spec or an offset that is not a whole number up to 2,147,483,647, 404 with
 *     `studio.refused.no-version` when the spec has no development version, and 422 with `studio.refused.release-abandoned` when its
 *     release was abandoned between the reads.
 * @public
 */
module.exports.developmentVersionView = async ( db, session, spec, language = "bg", offset = undefined ) => {
    requireDevelopmentReader( session );
    if ( typeof spec !== "string" || spec === "" ) {
        throw refuse( "studio.refused.unknown-spec" );
    }
    const from = offsetOf( offset );
    // Before looking for it: a person who may not see the spec is not told whether it has a version.
    if ( !canSeeSpec( session, spec ) ) {
        throw exceptions.raise( exceptions.exceptionCode.E_SEC_UNAUTHORIZED_ACCESS, null, exceptions.httpCode.C_403 );
    }
    const found = ( await listDevelopment( db ) ).find( ( one ) => one.spec === spec );
    if ( !found ) {
        throw refuse( "studio.refused.no-version", exceptions.httpCode.C_404 );
    }
    // A version in no release goes in by `submitRelease`'s check; one in a returned release goes back by `submitRound`'s, which has no
    // `released` rule. Both checks are the data layer's, so that no rule is kept here.
    const returned = found.release !== null && found.release.status === RELEASE_STATUS.RETURNED;
    // A release abandoned between `listDevelopment` and this read is said by name, as the release screen says it: unwrapped, the data layer's
    // TypeError for it was a 500 here alone (plan 9b's final review, deferred minors).
    const asked = ( returned ? resubmissionRefusals( db, found.release.id ) : submissionRefusals( db, found.version ) ).catch( ( error ) => {
        throw refusalOf( error );
    } );
    const [ anomalies, page, conflicts, refusals ] = await Promise.all( [ loadAnomalies( db, found.version ),
        loadEntryPage( db, found.version, { offset: from, limit: module.exports.ENTRIES_PAGE } ), listConflicts( db, found.version ), asked ] );
    const own = editorSpecsOf( session );
    return {
        version: found.version,
        spec: found.spec,
        name: specName( found.spec, language === "en" ? "en" : "bg" ),
        kind: found.kind,
        release: found.release,
        editable: ( own === null || own.includes( found.spec ) ) && !underReview( found.release ),
        categories: [ ...CATEGORIES ],
        anomalies: anomalies.map( ( anomaly ) => ( { type: anomaly.type, level: anomaly.level, message: anomaly.message, sheet: anomaly.sheet, row: anomaly.row,
            column: anomaly.column, item: anomaly.item } ) ),
        entries: page.entries.map( entryOf ),
        offset: from,
        pageSize: module.exports.ENTRIES_PAGE,
        total: page.marks.length,
        attention: {
            missing: page.marks.filter( ( mark ) => isBlank( mark.textBg ) || isBlank( mark.textEn ) ).length,
            flagged: page.marks.filter( ( mark ) => mark.flagged ).length
        },
        conflicts: conflicts.length,
        canSubmit: refusals.length === 0,
        // What keeps this version out, and, apart, what keeps another version of its release out: the round of a returned release holds
        // every version in it, so a reason names the version it is about. Another version's is told by its rule alone, never by its spec,
        // which this person may not be allowed to see.
        blockers: rulesOf( refusals.filter( ( refusal ) => refusal.version === null || refusal.version === found.version ) ),
        elsewhere: rulesOf( refusals.filter( ( refusal ) => refusal.version !== null && refusal.version !== found.version ) )
    };
};

// One correction of an entry or one to add, checked for the shape `correctChangelog` documents and rebuilt from the fields it
// knows, so that nothing else reaches the data layer or the edit log. The data layer's shape errors are `TypeError`s, which
// `refusalOf` leaves unmapped on purpose, so that a programming bug stays a 500: a body from a crafted request is refused here,
// as a refusal of its own, and never meets them.
const correctionOf = ( correction ) => {
    if ( !isObject( correction ) ) {
        throw refuse( "studio.refused.bad-correction" );
    }
    const keys = Object.keys( correction );
    if ( keys.includes( "add" ) ) {
        const { add } = correction;
        if ( keys.length !== 1 || !isObject( add ) || Object.keys( add ).some( ( key ) => ![ "category", "textBg", "textEn", "target", "identity" ].includes( key ) ) ) {
            throw refuse( "studio.refused.bad-correction" );
        }
        if ( !CATEGORIES.includes( add.category ) ) {
            throw refuse( "studio.refused.change-category" );
        }
        if ( ![ add.textBg, add.textEn ].every( ( text ) => text === undefined || isText( text ) ) || ![ add.target, add.identity ].every( ( one ) => one === undefined || isClean( one ) ) ) {
            throw refuse( "studio.refused.bad-correction" );
        }
        return { add: Object.fromEntries( Object.entries( add ).filter( ( [ , value ] ) => value !== undefined ) ) };
    }
    const fields = [ "category", "textBg", "textEn", "dropped" ];
    if ( keys.some( ( key ) => ![ "entry", "revision", ...fields ].includes( key ) ) || !isClean( correction.entry ) || correction.entry === "" || !isRevision( correction.revision ) ) {
        throw refuse( "studio.refused.bad-correction" );
    }
    if ( correction.category !== undefined && !CATEGORIES.includes( correction.category ) ) {
        throw refuse( "studio.refused.change-category" );
    }
    if ( ![ correction.textBg, correction.textEn ].every( ( text ) => text === undefined || isText( text ) ) || ( correction.dropped !== undefined && typeof correction.dropped !== "boolean" ) ) {
        throw refuse( "studio.refused.bad-correction" );
    }
    if ( !fields.some( ( field ) => correction[ field ] !== undefined ) ) {
        throw refuse( "studio.refused.entry-unchanged" );
    }
    return Object.fromEntries( [ "entry", "revision", ...fields ].filter( ( key ) => correction[ key ] !== undefined ).map( ( key ) => [ key, correction[ key ] ] ) );
};

// The body of a save, checked and rebuilt.
const savedBody = ( params ) => {
    if ( !isObject( params ) || typeof params.version !== "string" || params.version === "" || !Array.isArray( params.corrections ) ) {
        throw refuse( "studio.refused.bad-changelog-body" );
    }
    if ( params.corrections.length === 0 ) {
        throw refuse( "studio.refused.no-corrections" );
    }
    const corrections = params.corrections.map( correctionOf );
    const entries = corrections.filter( ( correction ) => correction.entry !== undefined ).map( ( correction ) => correction.entry );
    if ( new Set( entries ).size !== entries.length ) {
        throw refuse( "studio.refused.entry-twice" );
    }
    return { version: params.version, corrections: corrections };
};

// The answer to a save refused as stale: the entry as it is now, re-read with its revision, so that the screen shows it in place of the
// one it edited; or, when a refresh deleted it, its ID and `gone`, since there is nothing left to show.
const staleRefusal = async ( db, versionId, error ) => {
    const now = ( await loadEntries( db, versionId ) ).find( ( entry ) => entry.id === error.entry );
    return refuse( "studio.refused.stale", exceptions.httpCode.C_409, now ? { entry: entryOf( now ) } : { entry: error.entry, gone: true } );
};

/**
 * Saves an editor's corrections to a development version's changelog, all in one batch or none, recording who saved it.
 *
 * @method
 * @param {Object} db The portal's database.
 * @param {Object} session The requesting session.
 * @param {{version: string, corrections: Array<Object>}} params The version's ID, and the corrections as `correctChangelog` documents them:
 *     an entry's `{ entry, revision, category?, textBg?, textEn?, dropped? }` or `{ add: { category, textBg, textEn, target?, identity? } }`.
 * @returns {Promise<void>}
 * @throws {TiException} `E_SEC_UNAUTHORIZED_ACCESS` (403) unless the session edits this version's spec; 422 with a `studio.refused.*` label for a
 *     body that is not that shape or a version under review; 404 `studio.refused.no-version` for a version that is not a development version;
 *     409 `studio.refused.stale` when an entry changed since it was read, whose `data` carries `entry`, as it is now, or `{ entry: <id>, gone: true }`.
 * @public
 */
module.exports.saveChangelog = async ( db, session, params ) => {
    requireEditor( session );
    const { version, corrections } = savedBody( params );
    const found = ( await listDevelopment( db ) ).find( ( one ) => one.version === version );
    if ( !found ) {
        throw refuse( "studio.refused.no-version", exceptions.httpCode.C_404 );
    }
    requireSpecOf( session, found.spec );
    try {
        await correctChangelog( db, version, corrections, { actor: ( session.studio && session.studio.key ) || "", now: new Date() } );
    } catch ( error ) {
        throw error instanceof StaleEntryError ? await staleRefusal( db, version, error ) : refusalOf( error );
    }
};
