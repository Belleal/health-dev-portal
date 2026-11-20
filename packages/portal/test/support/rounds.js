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
 * Releases in the states the release screens show (plan 9b, Task 8), made through the data layer's own lifecycle functions,
 * as staff would move them: a code list's development version with a change, a release of one or more of them, and a release
 * the approver returned with comments. A release of CL008 and CL009 is a release that holds two specs, which a limited editor
 * of CL009 may not act on. Every text is synthetic and says so: nothing here is unpublished specification data.
 */

const { STAGE } = require( "@health-dev-portal/spec-model/kinds" );
const { loadEntries } = require( "@health-dev-portal/data/changelog" );
const { openDatabase } = require( "@health-dev-portal/data/database" );
const { loadIntoDevelopment } = require( "@health-dev-portal/data/development" );
const { directoryStore } = require( "@health-dev-portal/data/files" );
const { releaseOverview, submitRelease } = require( "@health-dev-portal/data/releases" );
const { returnRelease } = require( "@health-dev-portal/data/review" );
const { findVersion } = require( "@health-dev-portal/data/versions" );
const { productionContent } = require( "./seed" );

/**
 * The keys the studio gives the synthetic editor and approver (support/staff.js) when they sign in locally: the actor of what
 * they do, so that the screens show their names.
 *
 * @type {Readonly<{editor: string, approver: string}>}
 * @public
 */
module.exports.ACTORS = Object.freeze( { editor: "local:editor", approver: "local:approver" } );

/**
 * A release's summary, in both languages.
 *
 * @type {Readonly<{bg: string, en: string}>}
 * @public
 */
module.exports.SUMMARY = Object.freeze( { bg: "Синтетично издание за тестовете на портала", en: "A synthetic release for the portal's tests" } );

// Each load numbered, so that a list loaded again after a withdrawal is still a change from its base, and two loads differ.
let loads = 0;

/**
 * Runs `work` on the started portal's database and file store, as staff would write them, and closes the database after.
 *
 * @method
 * @param {{database: string, files: string}} portal As `startPortal` gives it.
 * @param {function( Object, Object ): Promise<*>} work Given the database and the file store.
 * @returns {Promise<*>} What `work` gives.
 * @public
 */
module.exports.withPortalData = async ( portal, work ) => {
    const db = await openDatabase( `sqlite:${ portal.database }` );
    try {
        return await work( db, directoryStore( portal.files ) );
    } finally {
        await db.close();
    }
};

/**
 * A code list's development version with one change of its own: the published list with its last entry's Bulgarian description
 * rewritten, loaded as an upload loads it, so that the changelog holds a detected entry. The version is started when the spec
 * has none.
 *
 * @method
 * @param {Object} db
 * @param {Object} store
 * @param {string} spec A code list in production in the seed.
 * @param {string} [actor] Who loads it; the editor without one.
 * @returns {Promise<string>} The development version's ID.
 * @public
 */
module.exports.developing = async ( db, store, spec, actor = module.exports.ACTORS.editor ) => {
    const content = await productionContent( db, spec );
    const last = content.list.entries[ content.list.entries.length - 1 ];
    loads += 1;
    last.description = { ...last.description, bg: `Синтетично променено описание ${ loads } за тестовете` };
    await loadIntoDevelopment( db, store, spec, content, { actor: actor, now: new Date() } );
    return ( await findVersion( db, spec, { stage: STAGE.DEVELOPMENT } ) ).id;
};

/**
 * Submits development versions together as one release, with `SUMMARY`.
 *
 * @method
 * @param {Object} db
 * @param {string[]} versions
 * @param {string} [actor] The editor without one.
 * @returns {Promise<string>} The release's ID.
 * @public
 */
module.exports.submitted = ( db, versions, actor = module.exports.ACTORS.editor ) => submitRelease( db, { versions: versions, summary: module.exports.SUMMARY, actor: actor,
    now: new Date() } );

/**
 * Returns a release's open round as the approver does, with a comment on the release, one on each version, and one on the first
 * version's first changelog entry: each kind a returned release can carry.
 *
 * @method
 * @param {Object} db
 * @param {string} release
 * @param {string} [actor] The approver without one.
 * @returns {Promise<Array<{version?: string, target?: string, text: string}>>} The comments, in the order written.
 * @public
 */
module.exports.returned = async ( db, release, actor = module.exports.ACTORS.approver ) => {
    const { versions } = await releaseOverview( db, release );
    const members = versions.filter( ( one ) => one.stage === STAGE.DEVELOPMENT );
    const [ entry ] = members.length > 0 ? await loadEntries( db, members[ 0 ].id ) : [];
    const comments = [
        { text: "Синтетичен коментар към изданието, за тестовете." },
        ...members.map( ( one ) => ( { version: one.id, text: `Синтетичен коментар към ${ one.spec }, за тестовете.` } ) ),
        ...( entry ? [ { version: members[ 0 ].id, target: `changelog:${ entry.id }`, text: "Синтетичен коментар към промяна, за тестовете." } ] : [] )
    ];
    await returnRelease( db, release, { comments: comments, actor: actor, now: new Date() } );
    return comments;
};

/**
 * A release of the given specs' development versions, each with a change of its own, submitted by the editor and returned by the
 * approver with comments (`returned`).
 *
 * @method
 * @param {Object} db
 * @param {Object} store
 * @param {string[]} specs Code lists in production in the seed, each with no development version in a release.
 * @param {{editor?: string, approver?: string}} [actors] Who submits and who returns it.
 * @returns {Promise<{release: string, versions: Object<string, string>, comments: Object[]}>} `versions` by spec.
 * @public
 */
module.exports.returnedRelease = async ( db, store, specs, { editor = module.exports.ACTORS.editor, approver = module.exports.ACTORS.approver } = {} ) => {
    const versions = {};
    for ( const spec of specs ) {
        versions[ spec ] = await module.exports.developing( db, store, spec, editor );
    }
    const release = await module.exports.submitted( db, specs.map( ( spec ) => versions[ spec ] ), editor );
    return { release: release, versions: versions, comments: await module.exports.returned( db, release, approver ) };
};
