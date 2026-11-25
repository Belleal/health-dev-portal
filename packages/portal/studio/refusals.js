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
 * How the studio refuses a request (plan 9a): a 422 whose `details` is a label key, which the framework's notification
 * looks up in the person's language and shows as the second line. A raw English sentence there reaches a Bulgarian screen
 * as English, so every refusal the studio raises goes through here.
 */

const exceptions = require( "@ti-engine/core/exceptions" );
const { StaleEntryError } = require( "@health-dev-portal/data/changelog" );
const { UploadSpecError } = require( "@health-dev-portal/data/development" );
const { EditConflictError } = require( "@health-dev-portal/data/editing" );
const { SubmissionRefusedError, WithdrawalChangedError } = require( "@health-dev-portal/data/releases" );
const { FrozenVersionError, UnderReviewError } = require( "@health-dev-portal/data/versions" );
const { UploadRefusedError } = require( "@health-dev-portal/importer/upload" );

/**
 * The rules a submission is refused by, as `SubmissionRefusedError` names them; each has a label `submit.<rule>`.
 *
 * @type {ReadonlyArray<string>}
 * @public
 */
module.exports.SUBMISSION_RULES = Object.freeze( [ "stage", "released", "spec", "blocking", "conflict", "open", "nothing", "past" ] );

/**
 * The reasons an upload is refused for a spec it names, as `UploadSpecError` gives them; each has a label
 * `upload.<reason>`, beside the importer's own reasons.
 *
 * @type {ReadonlyArray<string>}
 * @public
 */
module.exports.UPLOAD_SPEC_REASONS = Object.freeze( [ "unknown", "kind", "nomenclatures", "blocked" ] );

// What a data-layer `RangeError` or `TypeError` says, by label key. The data layer's sentences are read by `hdp-status`
// and other scripts, so they stay as they are and are recognised here. Only what an editor's action can meet is listed:
// a `TypeError` is mostly a caller's mistake (a body of the wrong shape), and one not listed is returned as it is, so that
// a programming bug stays a 500 and is never shown to a person as a refusal they could mend.
const STORE_REASONS = Object.freeze( [
    // Two first uploads into one spec race: the one that loses is told so by name, not as a 500.
    [ /^The spec .+ already has a development version\./, "studio.refused.development-exists" ],
    [ /^The spec .+ has no version with content to start from\./, "studio.refused.development-no-source" ],
    [ /^A release holds one version or more\./, "studio.refused.release-empty" ],
    [ /^Release .+ (was abandoned|was abandoned already)\.$/, "studio.refused.release-abandoned" ],
    [ /^Release .+ has reached production, and is not abandoned\./, "studio.refused.release-reached-production" ],
    [ /^Release .+ has nothing in implementation or testing to abandon/, "studio.refused.release-nothing-to-abandon" ],
    [ /^Version .+ is not a development version in a release\./, "studio.refused.version-not-in-release" ],
    [ /^There is no release /, "studio.refused.no-release" ],
    [ /^There is no version /, "studio.refused.no-version" ],
    [ /^There is no changelog entry /, "studio.refused.no-entry" ],
    [ /^"[^"]*" is not a change category/, "studio.refused.change-category" ],
    [ /is corrected twice in one save\.$/, "studio.refused.entry-twice" ],
    [ /^The correction of entry .+ changes nothing\.$/, "studio.refused.entry-unchanged" ],
    [ /^Changelog entry .+ is not in version /, "studio.refused.entry-elsewhere" ],
    [ /^Version .+ is in .+: only a version in development or implementation is edited/, "studio.refused.version-not-editable" ],
    [ /^Version .+ has no content to edit\./, "studio.refused.version-no-content" ],
    [ /^A column is not \w+ while the list has entries/, "studio.refused.column-with-entries" ],
    [ /^An? .+ is not (edited|inserted|removed|moved) in an? .+ version\.$/, "studio.refused.item-not-editable" ],
    [ /goes at the top, under no item\.$/, "studio.refused.item-parent" ],
    [ /^An? .+ goes under an? .+, and item .+ is none\.$/, "studio.refused.item-parent" ],
    [ /^Item .+ cannot go under itself\.$/, "studio.refused.item-under-itself" ],
    [ /^Position .+ is not between /, "studio.refused.position-outside" ],
    [ /^Item .+ was removed by an earlier edit of the same batch\./, "studio.refused.item-removed-earlier" ],
    [ /^Combining the two sides of a conflict/, "studio.refused.conflict-combined" ],
    [ /^"[^"]*" is not a choice: /, "studio.refused.conflict-choice" ],
    [ /^There is no conflict /, "studio.refused.conflict-settled" ],
    [ /has no place in the development version to go back to\.$/, "studio.refused.conflict-no-place" ],
    [ /^A status message is given in both languages/, "studio.refused.message-both-languages" ],
    [ /ends after it starts/, "studio.refused.window-ends-first" ],
    [ /is not an environment/, "studio.refused.unknown-environment" ],
    [ /is not a state/, "studio.refused.unknown-state" ],
    [ /is not a time\.$/, "studio.refused.time-invalid" ],
    [ /is not a role/, "studio.refused.unknown-role" ],
    [ /holds for every spec/, "studio.refused.role-every-spec" ],
    [ /is not a spec\.$/, "studio.refused.unknown-spec" ],
    [ /holds every spec or named ones/, "studio.refused.editor-both" ],
    [ /is not a person who has signed in/, "studio.refused.unknown-person" ],
    [ /A set of grants is a list/, "studio.refused.grants-not-list" ],
    [ /records who made it/, "studio.refused.no-author" ]
] );

/**
 * A 422 for a request the studio refuses, or another status when the refusal is of another kind.
 *
 * @method
 * @param {string} details A label key under `studio.refused`, or text with no key.
 * @param {number} [status] The HTTP status; 422 unless given.
 * @param {Object} [data] More for the client to read, beside `details`.
 * @returns {Error} To throw.
 * @public
 */
module.exports.refuse = ( details, status = exceptions.httpCode.C_422, data = {} ) => exceptions.raise( exceptions.exceptionCode.E_WEB_INVALID_REQUEST_BODY, { ...data, details: details }, status );

/**
 * The refusal for an error the data layer, the importer or `sofiaInstant` raised on an editor's or an admin's action.
 * Each lifecycle error class is a label key: a version under review or frozen, an upload refused, and a submission
 * refused by each rule it broke. A change made against an entry or item that has since changed is a 409, as it is a clash
 * with another person's save rather than a mistake in the request. A `RangeError` or `TypeError` is named by its
 * sentence when it is a known one.
 *
 * @method
 * @param {Error} error
 * @returns {Error} To throw: a 422 whose `details` is the reason's label key when it is known (an error's own `reason`
 *     first, then the data layer's sentence), and for a `RangeError` the raw sentence when it is not. Any other error,
 *     an unknown `TypeError` among them, is returned as it is, so that a programming bug stays a 500.
 * @public
 */
module.exports.refusalOf = ( error ) => {
    if ( error instanceof StaleEntryError || error instanceof EditConflictError ) {
        return module.exports.refuse( "studio.refused.stale", exceptions.httpCode.C_409 );
    }
    // A withdrawal confirmed on a release that has changed since: a clash with another person's write, as a stale edit is.
    if ( error instanceof WithdrawalChangedError ) {
        return module.exports.refuse( "studio.refused.withdraw-changed", exceptions.httpCode.C_409 );
    }
    if ( error instanceof UnderReviewError ) {
        return module.exports.refuse( "studio.refused.under-review" );
    }
    if ( error instanceof FrozenVersionError ) {
        return module.exports.refuse( "studio.refused.frozen" );
    }
    if ( error instanceof UploadRefusedError || error instanceof UploadSpecError ) {
        return module.exports.refuse( `studio.refused.upload.${ error.reason }` );
    }
    if ( error instanceof SubmissionRefusedError ) {
        const reasons = error.reasons.map( ( reason ) => ( { version: reason.version, rule: reason.rule } ) );
        return module.exports.refuse( `studio.refused.submit.${ reasons[ 0 ].rule }`, exceptions.httpCode.C_422, { reasons: reasons } );
    }
    if ( !( error instanceof RangeError ) && !( error instanceof TypeError ) ) {
        return error;
    }
    if ( error instanceof RangeError && typeof error.reason === "string" ) {
        return module.exports.refuse( error.reason );
    }
    const known = STORE_REASONS.find( ( [ pattern ] ) => pattern.test( error.message ) );
    if ( !known && error instanceof TypeError ) {
        return error;
    }
    return module.exports.refuse( known ? known[ 1 ] : error.message );
};
