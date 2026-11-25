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
 * of CL009 may not act on. A conflicted development version (Task 9) is one an approved change reached where it had changed the
 * same entries. Every text is synthetic and says so: nothing here is unpublished specification data.
 */

const { STAGE } = require( "@health-dev-portal/spec-model/kinds" );
const { listConflicts } = require( "@health-dev-portal/data/carry" );
const { loadEntries } = require( "@health-dev-portal/data/changelog" );
const { openDatabase } = require( "@health-dev-portal/data/database" );
const { loadIntoDevelopment } = require( "@health-dev-portal/data/development" );
const { applyEdits } = require( "@health-dev-portal/data/editing" );
const { directoryStore } = require( "@health-dev-portal/data/files" );
const { releaseOverview, submitRelease, submitRound } = require( "@health-dev-portal/data/releases" );
const { approveRelease, returnRelease } = require( "@health-dev-portal/data/review" );
const { findVersion, loadItems } = require( "@health-dev-portal/data/versions" );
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

/**
 * A code list's development version with open conflicts, made as the lifecycle makes them (design record §7.8). A development
 * version of the list goes through review into implementation; the next development version starts from it and changes the last
 * `items` entries' Bulgarian descriptions, as an upload would; then a change to the same entries' English descriptions is made in
 * implementation and approved as the release's second round. The approval carries that change to the development version, which
 * had changed each of those entries too: one conflict per entry.
 *
 * @method
 * @param {Object} db
 * @param {Object} store
 * @param {string} spec A code list in production in the seed, with `items` entries at least and no version in development or
 *     implementation.
 * @param {{items?: number, editor?: string, approver?: string}} [options] How many entries conflict, one without it; who edits and
 *     who approves.
 * @returns {Promise<{version: string, upstream: string, release: string, conflicts: Object[]}>} The development version, the version
 *     in implementation whose change caused the conflicts, its release, and the conflicts as `listConflicts` gives them.
 * @throws {Error} When the approval did not leave one conflict per entry, so that a test never runs on a premise that does not hold.
 * @public
 */
module.exports.conflicted = async ( db, store, spec, { items = 1, editor = module.exports.ACTORS.editor, approver = module.exports.ACTORS.approver } = {} ) => {
    const upstream = await module.exports.developing( db, store, spec, editor );
    const release = await module.exports.submitted( db, [ upstream ], editor );
    await approveRelease( db, store, release, { actor: approver, now: new Date() } );
    // The next development version, started from the one now in implementation, with the same entries changed.
    const content = await productionContent( db, spec );
    const changed = content.list.entries.slice( -items );
    changed.forEach( ( entry, index ) => {
        entry.description = { ...entry.description, bg: `Синтетично описание ${ index + 1 } от разработката, за тестовете` };
    } );
    await loadIntoDevelopment( db, store, spec, content, { actor: editor, now: new Date() } );
    const version = ( await findVersion( db, spec, { stage: STAGE.DEVELOPMENT } ) ).id;
    // The approved change: the same entries' English descriptions, edited in implementation and approved as the release's next round.
    const keys = new Set( changed.map( ( entry ) => entry.key ) );
    const rows = ( await loadItems( db, upstream ) ).filter( ( row ) => row.kind === "entry" && keys.has( row.identity ) );
    await applyEdits( db, store, upstream, rows.map( ( row ) => {
        const data = JSON.parse( row.data );
        return { op: "update", item: row.item_no, revision: row.revision,
            data: { ...data, description: { ...data.description, en: `A synthetic approved description of entry ${ row.identity }` } } };
    } ), { actor: editor, now: new Date() } );
    await submitRound( db, release, { actor: editor, now: new Date() } );
    await approveRelease( db, store, release, { actor: approver, now: new Date() } );
    const conflicts = await listConflicts( db, version );
    if ( conflicts.length !== items ) {
        throw new Error( `The approval left ${ conflicts.length } conflicts in ${ spec }'s development version, not ${ items }.` );
    }
    return { version: version, upstream: upstream, release: release, conflicts: conflicts };
};
