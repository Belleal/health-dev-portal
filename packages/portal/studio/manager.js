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
 * The studio's web application manager (plan 9a): the staff area the framework serves at `/studio/`, its screens at
 * `/app/:view` and its services at `POST /app/:service`. The portal server names this module in `application.classPath`,
 * and the framework constructs it with no arguments, so it reaches the database through `#studio/context`, never
 * through the server.
 */

// First: it lays the studio's texts under the application's before anything asks for one.
require( "#studio/labels" );
const logger = require( "@ti-engine/core/logger" );
const TiWebAppManager = require( "@ti-engine/web-framework/web-application" );
const context = require( "#studio/context" );
const { conflictsView, settleConflict } = require( "#studio/conflicts" );
const { developmentVersionView, developmentView, saveChangelog } = require( "#studio/development" );
const { announceWindow, changeStatus, environmentView, withdrawWindow } = require( "#studio/environment" );
const { changeGrants, peopleView } = require( "#studio/people" );
const { releaseView, releasesView, resubmitRelease, submitVersions, withdrawFromRelease } = require( "#studio/releases" );
const { ADMIN_ROLES, SESSION_ROLE, STAFF_ROLES, isEditor, isStudioAdmin, readsDevelopment } = require( "#studio/roles" );
const { saveSettings, settingsView } = require( "#studio/settings" );
const { uploadSpecsView } = require( "#studio/upload" );

// The sidebar entry each screen lights: a release lights the list it was opened from.
const SIDEBAR_ENTRY = Object.freeze( { dashboard: "home", releases: "releases", release: "releases", development: "development", upload: "upload", people: "people",
    settings: "settings", "environment-status": "environment-status" } );
// Who reads releases: the roles that read development versions, as design §5.2 gives both to a reader and an editor.
const READER_ROLES = Object.freeze( [ SESSION_ROLE.editor, SESSION_ROLE.reader, SESSION_ROLE.approver ] );

/**
 * The studio. Its screens come with the tasks that build them; until then it is the framework's shell, its sign-in and
 * a landing screen.
 *
 * @class StudioManager
 * @extends TiWebAppManager
 * @public
 */
class StudioManager extends TiWebAppManager {

    #hasSignIn = false;

    /**
     * @constructor
     */
    constructor() {
        super( "studio" );
        // Gates the HTML only: `releases`, `release` and the editor's services on them check the role, and the release's specs, themselves.
        this.addFragment( "releases", { title: "Releases", path: "fragments/frame-releases.html", roles: READER_ROLES } );
        this.addFragment( "release", { title: "Release", path: "fragments/frame-release.html", roles: READER_ROLES } );
        // Gates the HTML only: `development`, `development-version`, `conflicts`, `changelog-save` and `conflict-resolve` check the role, and the
        // spec, themselves.
        this.addFragment( "development", { title: "Development", path: "fragments/frame-development.html", roles: READER_ROLES } );
        // Gates the HTML only: `upload-specs` and the upload route check the role, and the editor's specs, themselves.
        this.addFragment( "upload", { title: "Upload", path: "fragments/frame-upload.html", roles: [ SESSION_ROLE.editor ] } );
        // Gates the HTML only: `people` as data and `people-grants` as a service check the role themselves (#studio/people).
        this.addFragment( "people", { title: "People", path: "fragments/frame-people.html", roles: ADMIN_ROLES } );
        this.addFragment( "settings", { title: "Settings", path: "fragments/frame-settings.html", roles: ADMIN_ROLES } );
        this.addFragment( "environment-status", { title: "Environment status", path: "fragments/frame-environment-status.html", roles: ADMIN_ROLES } );
    }

    /**
     * Whether anybody can sign in to the studio: `true` once the framework has handed over a list of methods in effect
     * that is not empty. `false` before it has, so the studio fails closed. With none, the studio does not exist (spec
     * §3, "No sign-in method, no staff area"): the portal server answers every staff address as one that is none.
     *
     * @returns {boolean}
     * @public
     */
    get hasSignIn() {
        return this.#hasSignIn;
    }

    /**
     * Keeps the sign-in methods in effect, as the framework hands them over at start: after `AuthManager#initialize` has
     * dropped any provider with no client ID, and before the server listens. The framework keeps its copy to itself, so
     * whether there are any is recorded here, and said when there are none.
     *
     * @method
     * @param {string[]} methods
     * @override
     * @public
     */
    setEnabledAuthMethods( methods ) {
        super.setEnabledAuthMethods( methods );
        this.#hasSignIn = Array.isArray( methods ) && methods.length > 0;
        if ( !this.#hasSignIn ) {
            logger.log( "The studio is off: no sign-in method is in effect (TI_WEB_AUTH_METHODS).", logger.logSeverity.NOTICE );
        }
    }

    /**
     * Answers the studio's own views and the framework's: `studio-home` is the landing screen's data, `upload-specs` the
     * Upload screen's, `development`, `development-version` (`?spec=`, and `?offset=` for a later page of its changelog) and `conflicts`
     * (`?version=`) the Development screen's, `releases` the
     * Releases screen's and `release` (`?id=`) one release's, and `config` is the framework's
     * answer with a `studio` block that says whether the person is an admin, an editor or a reader of development versions,
     * which the sidebar reads to show their entries. Every other view is the framework's.
     *
     * @method
     * @param {Object} session
     * @param {string} view
     * @param {Object} [options]
     * @returns {Promise<Object>}
     * @override
     * @public
     */
    async processDataRequest( session, view, options = {} ) {
        // The roles the session carries, never a role the framework adds for itself: an application's own would not be
        // the studio's to name on the landing screen.
        const roles = ( ( session && session.user && session.user.roles ) || [] ).filter( ( role ) => STAFF_ROLES.includes( role ) );
        if ( view === "studio-home" ) {
            return {
                name: ( session && session.user && session.user.name ) || "",
                roles: roles,
                // `null` is an editor of every spec, which is not the same as none. Only an editor has any: the session can still hold
                // the last read's specs after a refresh failed, and the roles are what that failure clears.
                editorSpecs: ( session && session.studio && roles.includes( SESSION_ROLE.editor ) ) ? session.studio.editorSpecs : [],
                admin: isStudioAdmin( roles )
            };
        }
        if ( view === "upload-specs" ) {
            return uploadSpecsView( context.instance.db, session, options.language, context.instance.uploadLimits );
        }
        if ( view === "development" ) {
            return developmentView( context.instance.db, session, options.language );
        }
        if ( view === "development-version" ) {
            return developmentVersionView( context.instance.db, session, options.query && options.query.spec, options.language, options.query && options.query.offset );
        }
        if ( view === "conflicts" ) {
            return conflictsView( context.instance.db, session, options.query && options.query.version );
        }
        if ( view === "releases" ) {
            return releasesView( context.instance.db, session, options.language );
        }
        if ( view === "release" ) {
            return releaseView( context.instance.db, session, options.query && options.query.id, options.language );
        }
        if ( view === "people" ) {
            return peopleView( context.instance.db, session, options.language );
        }
        if ( view === "settings" ) {
            return settingsView( context.instance.db, session, options.language );
        }
        if ( view === "environment-status" ) {
            return environmentView( context.instance.db, session, new Date(), options.language );
        }
        const answer = await super.processDataRequest( session, view, options );
        // `/app/config` is unprotected, so `session.user` may be absent: nobody is then an admin.
        // `sidebarNavMapping` is the sidebar's screen-to-entry table, which keeps the entry lit after a reload.
        // `editor` shows an editor's entries, and `development` the entry of a person who reads development versions (an editor, a
        // reader or an approver); the screens and services behind them check their roles themselves.
        return view === "config" ? { ...answer, studio: { admin: isStudioAdmin( roles ), editor: isEditor( roles ), development: readsDevelopment( roles ) }, sidebarNavMapping: SIDEBAR_ENTRY } : answer;
    }

    /**
     * Answers the studio's own services: `people-grants` replaces what one person holds, `settings-save` the self-approval setting, and
     * `status-set`, `maintenance-add` and `maintenance-cancel` the environments' status, `changelog-save` the corrections to a
     * development version's changelog, `conflict-resolve` the side an editor keeps of a conflict, `release-submit` a new release,
     * `release-resubmit` a returned release's next round, and `version-withdraw` a version out of its release. Every other service is
     * the framework's.
     *
     * @method
     * @param {Object} session
     * @param {string} service
     * @param {Object} params
     * @returns {Promise<Object>}
     * @override
     * @public
     */
    async processServiceRequest( session, service, params ) {
        if ( service === "people-grants" ) {
            await changeGrants( context.instance.db, session, params );
            return {};
        }
        // Checks the editor role, and the version's spec, itself.
        if ( service === "changelog-save" ) {
            await saveChangelog( context.instance.db, session, params );
            return {};
        }
        // Checks the editor role, and the conflict's spec, itself.
        if ( service === "conflict-resolve" ) {
            await settleConflict( context.instance.db, context.instance.store, session, params );
            return {};
        }
        // Each checks the editor role, and every spec of the release it acts on, itself; each answers what the screen goes on with.
        const releaseHandlers = { "release-submit": submitVersions, "release-resubmit": resubmitRelease, "version-withdraw": withdrawFromRelease };
        if ( Object.hasOwn( releaseHandlers, service ) ) {
            return releaseHandlers[ service ]( context.instance.db, session, params );
        }
        // Each of these checks the admin role itself: nothing here is gated but by that check.
        const handlers = { "settings-save": saveSettings, "status-set": changeStatus, "maintenance-add": announceWindow, "maintenance-cancel": withdrawWindow };
        if ( Object.hasOwn( handlers, service ) ) {
            await handlers[ service ]( context.instance.db, session, params );
            return {};
        }
        return super.processServiceRequest( session, service, params );
    }
}

module.exports = StudioManager;
