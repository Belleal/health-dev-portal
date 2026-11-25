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
 * The studio's Alpine components (plan 9a). The shell page loads this script before Alpine's own (see public/index.html),
 * and Alpine's CSP build starts when its script runs, so a component is registered on `alpine:init` and not later. Each
 * screen of the studio adds one `Alpine.data` call here. A browser script: no `require`, and nothing here renders markup
 * from data — a display name from the identity provider may contain some, so every value reaches the page by `x-text`.
 */

/* global Alpine -- the framework's Alpine, which has defined it by the time `alpine:init` fires. */

( () => {
    "use strict";

    // The label of a session role; a role the studio has no label for shows as it is named.
    const ROLE_LABEL = {
        "studio:reader": "studio.home.role.reader",
        "studio:editor": "studio.home.role.editor",
        "studio:approver": "studio.home.role.approver",
        "studio:admin": "studio.home.role.admin",
        "admin": "studio.home.role.admin"
    };

    // Runs a load once the application has its configuration and labels, as the framework's own screens do. The store
    // is the framework's: it fills `isInitialized` after `/app/config` and `/me`.
    const whenInitialized = ( component, load ) => {
        const application = Alpine.store( "tiApplication" );
        if ( application.isInitialized ) {
            load();
        } else {
            component.$watch( () => application.isInitialized, ( isInitialized ) => {
                if ( isInitialized ) {
                    load();
                }
            } );
        }
    };

    /**
     * The landing screen: the person's name and roles from `/app/studio-home`, or the notice that they have no access.
     *
     * @returns {Object}
     */
    const configureStudioHome = () => {
        return {
            loaded: false,
            name: "",
            roles: [],

            init() {
                whenInitialized( this, () => this.load() );
            },

            load() {
                Alpine.store( "tiApplication" ).sendRequest( "/app/studio-home" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    const application = Alpine.store( "tiApplication" );
                    this.name = String( data.name || "" );
                    this.roles = ( Array.isArray( data.roles ) ? data.roles : [] ).map( ( role ) => ( {
                        key: String( role ),
                        text: ROLE_LABEL[ role ] ? application.getLabel( ROLE_LABEL[ role ], String( role ) ) : String( role )
                    } ) );
                    this.loaded = true;
                } ).catch( ( error ) => {
                    if ( error && ( error.name === "AbortError" || error.isAborted ) ) {
                        return;
                    }
                    const application = Alpine.store( "tiApplication" );
                    application.notify( application.formatException( error ) );
                } );
            },

            // Shown only once the answer is in, so a person with access never sees the notice flash.
            hasRoles() {
                return this.loaded && this.roles.length > 0;
            },

            hasNoRoles() {
                return this.loaded && this.roles.length === 0;
            }
        };
    };

    /**
     * The sidebar's navigation slot: whether to show the admin's entries and the editor's. It sits inside the framework's
     * sidebar component, whose `active`, `home` and `navigate` it reads through Alpine's scope chain.
     *
     * @returns {Object}
     */
    const configureStudioNav = () => {
        // The server's `studio` block of /app/config; none until the configuration has loaded.
        const studio = () => {
            const configuration = Alpine.store( "tiApplication" ).configuration;
            return ( configuration && configuration.studio ) || {};
        };
        return {
            isAdmin() {
                return Boolean( studio().admin );
            },

            isEditor() {
                return Boolean( studio().editor );
            },

            readsDevelopment() {
                return Boolean( studio().development );
            },

            // The releases are read by the same three roles as the development versions (design §5.2): an editor, a reader and an approver.
            readsReleases() {
                return Boolean( studio().development );
            }
        };
    };

    /**
     * The sidebar's own words that the framework's component writes in English: the collapse button's name and the theme
     * button's text. Read from the store rather than the sidebar's scope, so the component works wherever it is put. The
     * framework's file has the same strings (CA-595); this is the studio's copy until that card lands.
     *
     * @returns {Object}
     */
    const configureStudioChrome = () => {
        const application = () => Alpine.store( "tiApplication" );
        return {
            collapseText() {
                return application().collapsed ? application().getLabel( "studio.nav.expand", "Expand sidebar" ) : application().getLabel( "studio.nav.collapse", "Collapse sidebar" );
            },

            // The button offers the other theme, so a daylight page says "Glass".
            themeText() {
                return application().theme === "daylight" ? application().getLabel( "studio.nav.theme-glass", "Glass theme" ) : application().getLabel( "studio.nav.theme-daylight", "Daylight theme" );
            }
        };
    };

    // Reader, approver and admin hold for every spec; only an editor's grant names specs.
    const EVERY_SPEC = "*";
    const ROLE_ORDER = [ "reader", "editor", "approver", "admin" ];

    /**
     * People: the staff with what each holds, a form that gives one of them roles, and the latest changes. Saving sends the
     * person's whole new set, as the server replaces the set and does not merge into it.
     *
     * @returns {Object}
     */
    const configurePeople = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const roleText = ( role ) => label( `studio.home.role.${ role }`, role );
        const holdsText = ( grants ) => {
            const parts = ROLE_ORDER.filter( ( role ) => grants.some( ( grant ) => grant.role === role ) ).map( ( role ) => {
                if ( role !== "editor" ) {
                    return roleText( role );
                }
                const specs = grants.filter( ( grant ) => grant.role === "editor" ).map( ( grant ) => grant.spec );
                return specs.includes( EVERY_SPEC ) ? `${ roleText( role ) } (${ label( "studio.people.all-specs", "every spec" ) })` : `${ roleText( role ) } (${ specs.join( ", " ) })`;
            } );
            return parts.length > 0 ? parts.join( ", " ) : label( "studio.people.none", "none" );
        };
        return {
            busy: true,
            loaded: false,
            people: [],
            specs: [],
            changes: [],
            form: null,
            // A save is in flight: a second click would send the person's set again, and the server writes a row of history for each.
            saving: false,

            init() {
                whenInitialized( this, () => this.load() );
            },

            load() {
                this.busy = true;
                return Alpine.store( "tiApplication" ).sendRequest( "/app/people" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    const people = Array.isArray( data.people ) ? data.people : [];
                    const names = new Map( people.map( ( one ) => [ one.key, String( one.name ) ] ) );
                    this.specs = ( Array.isArray( data.specs ) ? data.specs : [] ).map( String );
                    // Each button's name says whose roles it edits: a screen reader lists buttons apart from their rows, and a column of
                    // "Edit roles" tells them apart by nothing. The name starts with the visible text (WCAG 2.5.3).
                    this.people = people.map( ( one, index ) => ( { key: String( one.key ), name: String( one.name ), configuredAdmin: Boolean( one.configuredAdmin ),
                        grants: one.grants || [], holdsText: holdsText( one.grants || [] ), lastSeenText: String( one.lastSeenText || "" ),
                        buttonID: `ti-people-edit-${ index }`, editText: `${ label( "studio.people.edit", "Edit roles" ) }: ${ String( one.name ) }` } ) );
                    // Who it was done to and by, by name where the studio knows them: a key is an identity provider's, not for reading.
                    this.changes = ( Array.isArray( data.changes ) ? data.changes : [] ).map( ( one ) => ( { id: String( one.id ),
                        text: `${ String( one.atText || "" ) } · ${ names.get( one.key ) || one.key } · ${ holdsText( one.grants || [] ) } · ${ names.get( one.by ) || one.by }` } ) );
                    this.loaded = true;
                    this.busy = false;
                } ).catch( ( error ) => this.fail( error ) );
            },

            fail( error ) {
                this.busy = false;
                if ( error && ( error.name === "AbortError" || error.isAborted ) ) {
                    return;
                }
                const application = Alpine.store( "tiApplication" );
                application.notify( application.formatException( error ) );
            },

            // Puts the keyboard where the person's eyes are: on the form's heading when it opens, and on the row's button when it
            // closes, as the page would otherwise leave focus on an element that is gone (WCAG 2.4.3).
            focusLater( find ) {
                this.$nextTick( () => {
                    const element = find();
                    if ( element ) {
                        element.focus();
                    }
                } );
            },

            focusRow( key ) {
                const person = this.people.find( ( one ) => one.key === key );
                if ( person ) {
                    this.focusLater( () => document.getElementById( person.buttonID ) );
                }
            },

            // Refused while a save is in flight, as the rows' Edit buttons are disabled: that save's answer closes the form, and
            // a person opened meanwhile lost theirs, with what was typed on it, when it landed (CodeRabbit on #10). The form
            // being saved already keeps its Save and Cancel until then, so a second form would have had neither.
            edit( key ) {
                const person = this.people.find( ( one ) => one.key === key );
                if ( !person || this.saving ) {
                    return;
                }
                const editing = person.grants.filter( ( grant ) => grant.role === "editor" );
                const allSpecs = editing.length === 0 || editing.some( ( grant ) => grant.spec === EVERY_SPEC );
                const named = editing.map( ( grant ) => grant.spec ).filter( ( spec ) => spec !== EVERY_SPEC );
                // A spec the person holds that the database no longer lists stays on the form, or saving would drop it unseen.
                const specs = [ ...new Set( [ ...this.specs, ...named ] ) ].sort();
                this.form = {
                    key: person.key,
                    name: person.name,
                    reader: person.grants.some( ( grant ) => grant.role === "reader" ),
                    editor: editing.length > 0,
                    approver: person.grants.some( ( grant ) => grant.role === "approver" ),
                    admin: person.grants.some( ( grant ) => grant.role === "admin" ),
                    allSpecs: allSpecs,
                    someSpecs: !allSpecs,
                    specs: specs.map( ( id, index ) => ( { id: id, inputID: `ti-people-spec-${ index }`, checked: named.includes( id ) } ) )
                };
                this.focusLater( () => document.getElementById( "ti-people-form-title" ) );
            },

            isEditing() {
                return this.form !== null;
            },

            isSaving() {
                return this.saving;
            },

            cancel() {
                if ( this.saving ) {
                    return;
                }
                const key = this.form === null ? "" : this.form.key;
                this.form = null;
                this.focusRow( key );
            },

            setRole( role, checked ) {
                this.form[ role ] = Boolean( checked );
            },

            setAllSpecs( all ) {
                this.form.allSpecs = Boolean( all );
                this.form.someSpecs = !all;
            },

            setSpec( id, checked ) {
                const spec = this.form.specs.find( ( one ) => one.id === id );
                if ( spec ) {
                    spec.checked = Boolean( checked );
                }
            },

            hasNoChanges() {
                return this.changes.length === 0;
            },

            // An editor limited to named specs needs one: with none the set would silently hold no editor role.
            // Saving or not, the form says why a save is not possible only when it is the specs: see `cannotSave`.
            cannotSubmit() {
                return this.saving || this.cannotSave();
            },

            cannotSave() {
                return this.form === null || ( this.form.editor && this.form.someSpecs && !this.form.specs.some( ( spec ) => spec.checked ) );
            },

            save() {
                if ( this.cannotSubmit() ) {
                    return;
                }
                this.saving = true;
                const form = this.form;
                const grants = [ "reader", "approver", "admin" ].filter( ( role ) => form[ role ] ).map( ( role ) => ( { role: role, spec: EVERY_SPEC } ) );
                if ( form.editor ) {
                    const specs = form.allSpecs ? [ EVERY_SPEC ] : form.specs.filter( ( one ) => one.checked ).map( ( one ) => one.id );
                    grants.push( ...specs.map( ( spec ) => ( { role: "editor", spec: spec } ) ) );
                }
                Alpine.store( "tiApplication" ).sendRequest( "/app/people-grants", "POST", { key: form.key, grants: grants } ).then( () => {
                    this.form = null;
                    return this.load().then( () => this.focusRow( form.key ) );
                } ).catch( ( error ) => this.fail( error ) ).finally( () => {
                    this.saving = false;
                } );
            }
        };
    };

    // What a screen shows when a request fails: the framework's own notification, unless the request was only aborted.
    const reportFailure = ( error ) => {
        if ( error && ( error.name === "AbortError" || error.isAborted ) ) {
            return;
        }
        const application = Alpine.store( "tiApplication" );
        application.notify( application.formatException( error ) );
    };

    /**
     * Settings: whether an approver may approve a round they submitted themselves.
     *
     * @returns {Object}
     */
    const configureSettings = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        return {
            busy: true,
            loaded: false,
            saving: false,
            selfApproval: true,
            // The line under the switch, written whole so the template reads one plain property; empty until someone has changed it.
            lastChangeText: "",

            init() {
                whenInitialized( this, () => this.load() );
            },

            // Returns the request, settled either way, so a save can hold its guard until the refresh is in.
            load() {
                this.busy = true;
                return Alpine.store( "tiApplication" ).sendRequest( "/app/settings" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    // Anything but an explicit `false` is read as allowed, as the review code reads a missing setting.
                    this.selfApproval = data.selfApproval !== false;
                    const last = data.lastChange;
                    this.lastChangeText = ( last && typeof last === "object" ) ? `${ label( "studio.settings.last-change", "Last changed by" ) } ${ String( last.name ) }, ${ String( last.atText ) }` : "";
                    this.loaded = true;
                    this.busy = false;
                } ).catch( ( error ) => {
                    this.busy = false;
                    reportFailure( error );
                } );
            },

            setSelfApproval( checked ) {
                this.selfApproval = Boolean( checked );
            },

            isSaving() {
                return this.saving;
            },

            save() {
                if ( this.saving ) {
                    return;
                }
                this.saving = true;
                // The guard holds until the refresh has landed or failed. Released on the save's answer, it let a second save be
                // sent while the first one's refresh was on its way, and that refresh then put the older value back on the
                // screen while the newer save was in flight (CodeRabbit on #10). `load` settles either way, having reported its
                // own failure, so `finally` always runs.
                Alpine.store( "tiApplication" ).sendRequest( "/app/settings-save", "POST", { selfApproval: this.selfApproval } ).then( () => this.load() )
                    .catch( ( error ) => reportFailure( error ) ).finally( () => {
                        this.saving = false;
                    } );
            }
        };
    };

    /**
     * Environment status: each environment's state, a form to set it, the windows to come with a form to announce one, and
     * the recent updates. The server writes the times in Sofia time and the messages in the screen's language; this lays
     * the lines out with the labels. The window's times go back as the inputs give them, `yyyy-mm-ddThh:mm`, which the
     * server reads as Sofia time.
     *
     * @returns {Object}
     */
    const configureEnvironment = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const environmentText = ( id ) => label( `studio.environment.env.${ id }`, String( id ) );
        const stateText = ( id ) => id === null || id === undefined ? label( "studio.environment.not-reported", "Not reported" ) : label( `studio.environment.state.${ id }`, String( id ) );
        const joined = ( parts ) => parts.filter( ( part ) => part !== "" ).join( " · " );
        return {
            busy: true,
            loaded: false,
            environments: [],
            states: [],
            current: [],
            windows: [],
            events: [],
            statusEnvironment: "",
            statusState: "",
            windowEnvironment: "",
            statusMessageBg: "",
            statusMessageEn: "",
            windowMessageBg: "",
            windowMessageEn: "",
            startsAt: "",
            endsAt: "",
            // A write is in flight. Each post inserts a row that shows on the public status page and in its Atom feed, where a
            // feed reader keeps both of two entries for good, so a second click must not send a second request.
            saving: false,

            init() {
                whenInitialized( this, () => this.load() );
            },

            // Returns the request, settled either way: `send` holds its guard on it. Without it `send`'s `finally` ran before the
            // refresh, and a slow first refresh put an older "Now" and an older state on the form while a newer status was in
            // flight (CodeRabbit on #10).
            load() {
                this.busy = true;
                return Alpine.store( "tiApplication" ).sendRequest( "/app/environment-status" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    const list = ( value ) => Array.isArray( value ) ? value : [];
                    this.environments = list( data.environments ).map( ( id ) => ( { id: String( id ), text: environmentText( id ) } ) );
                    this.states = list( data.states ).map( ( id ) => ( { id: String( id ), text: stateText( id ) } ) );
                    // The message in both languages, each named: staff edit both halves of a public text, and the screen's language
                    // is not the public page's reader's.
                    const messageIn = ( one, language ) => one.message && one.message[ language ] ? `${ label( `studio.environment.message-${ language }`, language ) }: ${ String( one.message[ language ] ) }` : "";
                    this.current = list( data.current ).map( ( one ) => ( { environment: String( one.environment ), state: one.state === null || one.state === undefined ? null : String( one.state ),
                        text: joined( [ environmentText( one.environment ), stateText( one.state ), messageIn( one, "bg" ), messageIn( one, "en" ), String( one.updatedAtText || "" ) ] ) } ) );
                    // The cancel button's name says which window it cancels: a screen reader lists buttons apart from their rows.
                    this.windows = list( data.windows ).map( ( one ) => ( { id: String( one.id ),
                        text: joined( [ environmentText( one.environment ), `${ String( one.startsAtText ) } – ${ String( one.endsAtText ) }`, String( one.messageText || "" ) ] ),
                        cancelText: `${ label( "studio.environment.cancel", "Cancel" ) }: ${ environmentText( one.environment ) }, ${ String( one.startsAtText ) } – ${ String( one.endsAtText ) }` } ) );
                    this.events = list( data.events ).map( ( one ) => ( { id: String( one.id ), text: one.kind === "maintenance"
                        ? joined( [ String( one.atText || "" ), environmentText( one.environment ), `${ label( "studio.environment.window-event", "Maintenance" ) } ${ String( one.startsAtText ) } – ${ String( one.endsAtText ) }`
                            + ( one.cancelled ? ` (${ label( "studio.environment.cancelled", "cancelled" ) })` : "" ), String( one.messageText || "" ) ] )
                        : joined( [ String( one.atText || "" ), environmentText( one.environment ), stateText( one.state ), String( one.messageText || "" ) ] ) } ) );
                    // A select needs a value that is one of its options.
                    const first = ( options, current ) => options.some( ( one ) => one.id === current ) || options.length === 0 ? current : options[ 0 ].id;
                    this.statusEnvironment = first( this.environments, this.statusEnvironment );
                    this.statusState = first( this.states, this.statusState );
                    // The form starts on what the chosen environment is now: it would otherwise start on "operational", and a Set
                    // pressed without a choice would overwrite that environment's public state with it.
                    this.followEnvironment( this.statusEnvironment );
                    this.windowEnvironment = first( this.environments, this.windowEnvironment );
                    this.loaded = true;
                    this.busy = false;
                } ).catch( ( error ) => this.fail( error ) );
            },

            fail( error ) {
                this.busy = false;
                reportFailure( error );
            },

            // The state select shows the chosen environment's current state, the first one when it has never been set.
            followEnvironment( environment ) {
                const one = this.current.find( ( entry ) => entry.environment === environment );
                if ( one && one.state !== null && this.states.some( ( state ) => state.id === one.state ) ) {
                    this.statusState = one.state;
                } else if ( this.states.length > 0 ) {
                    this.statusState = this.states[ 0 ].id;
                }
            },

            isSaving() {
                return this.saving;
            },

            hasNoWindows() {
                return this.windows.length === 0;
            },

            hasNoEvents() {
                return this.events.length === 0;
            },

            // Both times are needed; the server judges the rest, and says why when it refuses.
            cannotAnnounce() {
                return this.saving || this.startsAt === "" || this.endsAt === "";
            },

            // After a change the screen is loaded again, so what it shows is what the server holds, and the guard holds until
            // that refresh has landed or failed. The fields are emptied only once the server has accepted the change: a refusal
            // must leave what was typed to be corrected.
            send( service, body, emptied ) {
                if ( this.saving ) {
                    return;
                }
                this.saving = true;
                Alpine.store( "tiApplication" ).sendRequest( `/app/${ service }`, "POST", body ).then( () => {
                    Object.assign( this, emptied || {} );
                    return this.load();
                } ).catch( ( error ) => this.fail( error ) ).finally( () => {
                    this.saving = false;
                } );
            },

            setStatus() {
                this.send( "status-set", { environment: this.statusEnvironment, state: this.statusState, messageBg: this.statusMessageBg, messageEn: this.statusMessageEn },
                    { statusMessageBg: "", statusMessageEn: "" } );
            },

            announce() {
                if ( this.cannotAnnounce() ) {
                    return;
                }
                this.send( "maintenance-add", { environment: this.windowEnvironment, startsAt: this.startsAt, endsAt: this.endsAt, messageBg: this.windowMessageBg,
                    messageEn: this.windowMessageEn }, { windowMessageBg: "", windowMessageEn: "", startsAt: "", endsAt: "" } );
            },

            cancelWindow( id ) {
                this.send( "maintenance-cancel", { id: id } );
            }
        };
    };

    // An anomaly as one line of a list, on the Upload screen and on the Development screen: its level, where in the file it was found,
    // and the importer's message. The level is written, so that the split between blocking and warning is never told by colour alone.
    // The importer writes its messages in English (HEL-55); a type the studio names itself, such as the data layer's `unchecked-content`,
    // which stands in for a check not yet written, is said by its label in the screen's language, and marked as that language.
    const anomalyLine = ( anomaly, index ) => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const level = anomaly.level === "blocking" ? label( "studio.upload.level.blocking", "Blocking" ) : label( "studio.upload.level.warning", "Warning" );
        const place = [ [ "studio.upload.sheet", anomaly.sheet ], [ "studio.upload.row", anomaly.row ], [ "studio.upload.column", anomaly.column ] ]
            .filter( ( [ , value ] ) => value !== null && value !== undefined && value !== "" ).map( ( [ key, value ] ) => `${ label( key, "" ) } ${ String( value ) }` );
        const named = label( `studio.anomaly.${ String( anomaly.type || "" ) }`, "" );
        return { id: index, lead: `${ level }${ place.length > 0 ? ` (${ place.join( ", " ) })` : "" }:`, message: named || String( anomaly.message || anomaly.type || "" ),
            lang: named ? ( document.documentElement.lang || "bg" ) : "en" };
    };

    // How many anomalies of one level the Upload screen lists: thousands would hold the page while Alpine draws them, and
    // the first ones already say what to mend. The count says how many more there are.
    const ANOMALIES_SHOWN = 200;

    // A spec as the Development and release screens show it: its name and its ID, or its ID alone where it has no name of its own.
    const specTextOf = ( one ) => one.name && one.name !== one.spec ? `${ String( one.name ) } (${ String( one.spec ) })` : String( one.spec );
    const kindTextOf = ( kind ) => Alpine.store( "tiApplication" ).getLabel( `studio.upload.kind.${ kind }`, String( kind ) );
    const anomaliesTextOf = ( counts ) => `${ Alpine.store( "tiApplication" ).getLabel( "studio.upload.blocking", "Blocking" ) } ${ Number( counts.blocking ) } · `
        + `${ Alpine.store( "tiApplication" ).getLabel( "studio.upload.warnings", "Warnings" ) } ${ Number( counts.warning ) }`;

    // Puts focus on the first of `ids` the screen has drawn, once it has drawn it. The button that was pressed is often gone by then (a list
    // swapped for a version, a form closed), and focus left on a removed element falls back to the page: a keyboard or screen reader user would
    // start again from the top (WCAG 2.4.3).
    const focusFirst = ( component, ids ) => component.$nextTick( () => {
        const element = ids.map( ( id ) => document.getElementById( id ) ).find( ( one ) => one !== null );
        if ( element ) {
            element.focus();
        }
    } );

    // Where focus goes on the screen opened next. A screen opened by a button of another screen loses that button with the screen, so the
    // screen that opens it says where focus should land, and the screen that arrives takes it once it has drawn. Kept here, outside both
    // screens, since this script outlives the fragments it serves; a screen opened by the sidebar or the address bar finds none.
    let arrival = null;
    const openScreenFocused = ( screen, ids ) => {
        arrival = ids;
        Alpine.store( "tiApplication" ).openScreen( screen );
    };
    const takeArrival = ( component ) => {
        if ( arrival !== null ) {
            const ids = arrival;
            arrival = null;
            focusFirst( component, ids );
        }
    };

    // The reasons a submission or a round is refused for, as lines of a list: the spec a reason is on, by the name the screen shows it by,
    // then its label, which the server chose. A reason on the release as a whole, or on a version the person may not see, comes with no
    // spec, and is its label alone: another person's spec is never named.
    const reasonLines = ( reasons, specTexts ) => ( Array.isArray( reasons ) ? reasons : [] ).map( ( reason, index ) => {
        const text = Alpine.store( "tiApplication" ).getLabel( String( reason.label ), String( reason.rule ) );
        const spec = ( reason.spec === null || reason.spec === undefined ) ? "" : ( specTexts.get( String( reason.spec ) ) || String( reason.spec ) );
        return { id: index, text: spec === "" ? text : `${ spec }: ${ text }` };
    } );

    // Sends a file to the upload route as its raw bytes: the framework's `sendRequest` sends JSON only, and a service's
    // body is read under 1 MiB. The token comes from the session's cookie, as `sendRequest` takes it, and the name goes
    // percent-encoded, since `fetch` refuses a header value outside ISO-8859-1 and a Bulgarian file name is Cyrillic
    // (measured). Settles with the answer's data, or rejects with the framework's error body for the notification.
    const postFile = ( spec, step, file ) => fetch( `/app/upload/${ encodeURIComponent( spec ) }?step=${ step }`, {
        method: "POST",
        headers: {
            "Accept": "application/json",
            "Content-Type": "application/octet-stream",
            "X-Upload-Name": encodeURIComponent( file.name ),
            "x-xsrf-token": Alpine.store( "tiToolbox" ).getCookie( "ti-xsrf-token" ) || ""
        },
        credentials: "same-origin",
        cache: "no-store",
        body: file
    } ).then( ( response ) => {
        const type = ( response.headers.get( "content-type" ) || "" ).toLowerCase();
        const body = type.includes( "application/json" ) ? response.json() : Promise.resolve( { message: response.statusText } );
        return body.then( ( value ) => ( response.ok && value && value.isSuccessful !== false ) ? value.data : Promise.reject( { isSuccessful: false, ...value } ) );
    } );

    /**
     * Upload: a spec and a file, checked, then loaded into the spec's development version. Load is offered only for the
     * file and the spec of the last successful check: changing either takes it away, and coming back to them does not give
     * it back without a new check. A file over the size limit is refused here, without a request; the server refuses it
     * again in any case. While a step runs, the work is marked busy, both buttons are held and a second step is refused:
     * a CL011 load takes 10-17 s on PostgreSQL (plan 9b, Task 4c).
     *
     * @returns {Object}
     */
    const configureUpload = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const number = ( value, digits ) => new Intl.NumberFormat( document.documentElement.lang || undefined, { maximumFractionDigits: digits } ).format( value );
        const sizeText = ( bytes ) => bytes < 1024 * 1024 ? `${ number( bytes / 1024, 0 ) } KB` : `${ number( bytes / ( 1024 * 1024 ), 1 ) } MB`;
        const kindText = ( kind ) => label( `studio.upload.kind.${ kind }`, String( kind ) );
        const stateText = ( state ) => label( `studio.upload.state.${ state }`, String( state ) );
        // A spec as the list shows it: its name and its ID, or its ID alone where it has no name of its own.
        const specText = ( one ) => one.name && one.name !== one.id ? `${ one.name } (${ one.id })` : one.id;
        const lineOf = anomalyLine;
        return {
            busy: true,
            loaded: false,
            specs: [],
            limits: null,
            limitLines: [],
            spec: "",
            file: null,
            tooLarge: false,
            targetText: "",
            statusText: "",
            // The step running, "check" or "load", or "" for none: a second press while one runs would send the file again,
            // and a second load would write it twice.
            working: "",
            // The file and spec of the last successful check, and what it counted; Load is offered for exactly these.
            checked: null,
            checkedChanges: null,
            resultTitle: "",
            changesText: "",
            countsText: "",
            blocking: [],
            warnings: [],
            blockingTitle: "",
            warningsTitle: "",
            moreBlockingText: "",
            moreWarningsText: "",
            showsResult: false,

            init() {
                whenInitialized( this, () => this.load() );
            },

            // Reads the specs and their states again without hiding the form, which would lose the chosen file with its input.
            load() {
                return Alpine.store( "tiApplication" ).sendRequest( "/app/upload-specs" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    this.specs = ( Array.isArray( data.specs ) ? data.specs : [] ).map( ( one ) => ( { id: String( one.id ), kind: String( one.kind ), state: String( one.state ),
                        name: String( one.name || one.id ), text: specText( { id: String( one.id ), name: String( one.name || "" ) } ) } ) );
                    this.limits = ( data.limits && typeof data.limits === "object" ) ? data.limits : null;
                    this.limitLines = this.limits === null ? [] : [
                        { id: "size", text: `${ label( "studio.upload.limit-size", "File size: up to" ) } ${ sizeText( this.limits.maxBytes ) }` },
                        { id: "inflated", text: `${ label( "studio.upload.limit-inflated", "A workbook's content once unpacked: up to" ) } ${ sizeText( this.limits.maxInflatedBytes ) }` },
                        { id: "time", text: `${ label( "studio.upload.limit-time", "Time to read it: up to" ) } ${ number( this.limits.timeoutMs / 1000, 0 ) } s` }
                    ];
                    if ( !this.specs.some( ( one ) => one.id === this.spec ) ) {
                        this.spec = this.specs.length > 0 ? this.specs[ 0 ].id : "";
                    }
                    this.describeTarget();
                    this.loaded = true;
                    this.busy = false;
                } ).catch( ( error ) => {
                    this.busy = false;
                    reportFailure( error );
                } );
            },

            chosen() {
                return this.specs.find( ( one ) => one.id === this.spec ) || null;
            },

            // The chosen spec named whole, beside the file: a module's workbook and a code list's CSV do not say which spec
            // they are, so a list's CSV would load into whichever list is chosen.
            describeTarget() {
                const one = this.chosen();
                this.targetText = one === null ? label( "studio.upload.no-target", "choose a spec" ) : `${ one.text } · ${ kindText( one.kind ) } · ${ stateText( one.state ) }`;
            },

            hasSpecs() {
                return this.loaded && this.specs.length > 0;
            },

            hasNoSpecs() {
                return this.loaded && this.specs.length === 0;
            },

            isCodeList() {
                const one = this.chosen();
                return one !== null && one.kind === "code-list";
            },

            isWorking() {
                return this.working !== "";
            },

            chooseSpec( value ) {
                this.spec = String( value );
                this.forget();
                this.describeTarget();
            },

            chooseFile( event ) {
                const files = event && event.target ? event.target.files : null;
                this.file = files && files.length > 0 ? files[ 0 ] : null;
                this.tooLarge = this.file !== null && this.limits !== null && this.file.size > this.limits.maxBytes;
                this.forget();
            },

            // Whatever was checked or shown is of another file or spec now. A file over the limit stays refused, whatever
            // the spec, and the screen keeps saying why.
            forget() {
                this.checked = null;
                this.checkedChanges = null;
                this.clearResult();
                this.statusText = this.tooLarge
                    ? `${ label( "studio.refused.upload.size", "The file is larger than allowed." ) } ${ label( "studio.upload.limit-size", "File size: up to" ) } ${ sizeText( this.limits.maxBytes ) }`
                    : "";
            },

            clearResult() {
                Object.assign( this, { showsResult: false, resultTitle: "", changesText: "", countsText: "", blocking: [], warnings: [], blockingTitle: "", warningsTitle: "",
                    moreBlockingText: "", moreWarningsText: "" } );
            },

            cannotCheck() {
                return this.isWorking() || this.file === null || this.tooLarge || this.chosen() === null;
            },

            // The very file of the last check, for the very spec: compared by name, size and time of change, since a File
            // read again from the input is another object even when it is the same file.
            isChecked() {
                const checked = this.checked;
                const file = this.file;
                return checked !== null && file !== null && checked.spec === this.spec && checked.name === file.name && checked.size === file.size
                    && checked.lastModified === file.lastModified;
            },

            // Under review, the server refuses a load: the button says so before it is pressed.
            cannotLoad() {
                const one = this.chosen();
                return this.isWorking() || !this.isChecked() || one === null || one.state === "review";
            },

            hasResult() {
                return this.showsResult;
            },

            hasChanges() {
                return this.changesText !== "";
            },

            hasBlocking() {
                return this.blocking.length > 0;
            },

            hasWarnings() {
                return this.warnings.length > 0;
            },

            hasNoAnomalies() {
                return this.showsResult && this.blocking.length === 0 && this.warnings.length === 0;
            },

            hasMoreBlocking() {
                return this.moreBlockingText !== "";
            },

            hasMoreWarnings() {
                return this.moreWarningsText !== "";
            },

            check() {
                if ( this.cannotCheck() ) {
                    return;
                }
                this.send( "check" );
            },

            confirmLoad() {
                if ( this.cannotLoad() ) {
                    return;
                }
                this.send( "load" );
            },

            // Lays out what an answer says: the spec it was for, named again, what the check counted, and the anomalies,
            // blocking first.
            show( title, changes, anomalies ) {
                const list = Array.isArray( anomalies ) ? anomalies : [];
                const blocking = list.filter( ( one ) => one.level === "blocking" );
                const warnings = list.filter( ( one ) => one.level !== "blocking" );
                const more = ( count ) => count > ANOMALIES_SHOWN ? `${ label( "studio.upload.more", "More not shown:" ) } ${ count - ANOMALIES_SHOWN }` : "";
                Object.assign( this, {
                    showsResult: true,
                    resultTitle: title,
                    changesText: changes ? `${ label( "studio.upload.changes", "Changes" ) }: ${ label( "studio.upload.added", "added" ) } ${ changes.added } · `
                        + `${ label( "studio.upload.changed", "changed" ) } ${ changes.changed } · ${ label( "studio.upload.removed", "removed" ) } ${ changes.removed }` : "",
                    countsText: `${ label( "studio.upload.anomalies", "Anomalies" ) }: ${ label( "studio.upload.blocking", "Blocking" ) } ${ blocking.length } · `
                        + `${ label( "studio.upload.warnings", "Warnings" ) } ${ warnings.length }`,
                    blocking: blocking.slice( 0, ANOMALIES_SHOWN ).map( lineOf ),
                    warnings: warnings.slice( 0, ANOMALIES_SHOWN ).map( lineOf ),
                    blockingTitle: `${ label( "studio.upload.blocking", "Blocking" ) } (${ blocking.length })`,
                    warningsTitle: `${ label( "studio.upload.warnings", "Warnings" ) } (${ warnings.length })`,
                    moreBlockingText: more( blocking.length ),
                    moreWarningsText: more( warnings.length )
                } );
            },

            // One step, sent once: the guard holds until the answer, and after a load until the specs' states are read again.
            send( step ) {
                if ( this.working !== "" ) {
                    return;
                }
                const one = this.chosen();
                const file = this.file;
                const sent = { spec: one.id, name: file.name, size: file.size, lastModified: file.lastModified };
                const target = `${ one.text } · ${ kindText( one.kind ) }`;
                // A new check replaces the last one, whatever it answers: left in place, a check of the same file that was then
                // refused (its time, a fault, a full gate) kept Load offered on the strength of the earlier one.
                if ( step === "check" ) {
                    this.checked = null;
                    this.checkedChanges = null;
                    this.clearResult();
                }
                this.working = step;
                this.statusText = step === "check" ? label( "studio.upload.working-check", "Checking the file…" ) : label( "studio.upload.working-load", "Loading the file into development…" );
                postFile( one.id, step, file ).then( ( data ) => {
                    if ( step === "check" ) {
                        this.checked = sent;
                        this.checkedChanges = data.changes || null;
                        this.show( `${ label( "studio.upload.checked-for", "Check result for" ) } ${ target }`, this.checkedChanges, data.anomalies );
                        this.statusText = `${ label( "studio.upload.checked", "Checked, and nothing written:" ) } ${ target }. ${ this.changesText }. ${ this.countsText }.`;
                        return undefined;
                    }
                    // Loaded: the same file is not loaded again without a new check. A load answers no counts of its own, and the check's are
                    // not shown as the load's: they said "added 1" for an entry another editor's load had added in between (CodeRabbit on PR 11).
                    this.checked = null;
                    this.checkedChanges = null;
                    this.show( `${ label( "studio.upload.loaded", "Loaded into development:" ) } ${ target }`, null, data.anomalies );
                    this.statusText = `${ label( "studio.upload.loaded", "Loaded into development:" ) } ${ target }. ${ this.countsText }.`;
                    return this.load();
                } ).catch( ( error ) => {
                    const application = Alpine.store( "tiApplication" );
                    const formatted = application.formatException( error );
                    const data = error && error.exception && error.exception.data;
                    // A file that cannot be read whole comes back with the anomalies that say why: they are what to mend.
                    if ( data && Array.isArray( data.anomalies ) ) {
                        this.show( label( "studio.upload.blocked-title", "The file cannot be read whole, and nothing was written. What to mend in it:" ), null, data.anomalies );
                    }
                    // The reason, where the server gave one: the first line is the framework's general one ("The request body
                    // is not recognized…"), which the notification shows above it.
                    this.statusText = String( formatted.details || formatted.message || "" );
                    reportFailure( error );
                } ).finally( () => {
                    this.working = "";
                } );
            }
        };
    };

    /**
     * Development: the development versions the person may see, and one version's anomalies and changelog. An editor of the
     * version's spec corrects the changelog's entries in place, and saves every correction in one request. A save refused as
     * stale gives the entry as it is now: the screen shows it in place of the one edited, says why, and keeps every other
     * unsaved correction, so that nothing the person typed is lost to somebody else's save or an upload. A version with open
     * conflicts shows them in a section of their own (plan 9b, Task 9), where its spec's editor keeps the approved side or their
     * own of each, one at a time; a choice refused as stale shows that conflict as it is now, in its place.
     *
     * @returns {Object}
     */
    const configureDevelopment = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const releaseText = ( release ) => ( release === null || release === undefined )
            ? label( "studio.development.status.none", "Not in a release" )
            : label( `studio.development.status.${ release.status }`, String( release.status ) );
        const nullable = ( text ) => ( text === null || text === undefined ) ? "" : String( text );
        // A text cleared is a text the entry no longer has, which the data layer keeps as none and the screen marks as missing.
        const wire = ( text ) => text === "" ? null : text;
        const isBlank = ( text ) => text.trim() === "";
        // Numbers the entries queued to add, so that each has a key of its own in the list.
        let additionCounter = 0;
        const uploadText = ( upload ) => upload === null || upload === undefined ? label( "studio.development.no-upload", "Nothing uploaded" )
            : `${ String( upload.by ) }, ${ String( upload.atText ) }, ${ upload.file === null || upload.file === undefined ? label( "studio.development.no-file", "no file recorded" ) : String( upload.file ) }`;
        const targetText = ( target ) => ( target === null || target === undefined ) ? "" : `${ String( target.kind ) } ${ String( target.identity || "" ) }`.trim();
        // What heads an entry: the item it is about, or for one an editor added, which is about none, its category and the start of its text,
        // in the screen's language first. Its ID headed it before, a UUID nobody reads (Task 7's browser check).
        const headingOf = ( entry ) => {
            const target = targetText( entry.target );
            if ( target !== "" ) {
                return `${ label( "studio.development.entry", "Change" ) }: ${ target }`;
            }
            const texts = document.documentElement.lang === "en" ? [ entry.textEn, entry.textBg ] : [ entry.textBg, entry.textEn ];
            const text = nullable( texts.find( ( one ) => !isBlank( nullable( one ) ) ) ).trim().replace( /\s+/g, " " );
            const start = text.length > 60 ? `${ text.slice( 0, 60 ).trimEnd() }…` : text;
            const category = label( `studio.development.categories.${ entry.category }`, String( entry.category ) );
            return `${ label( "studio.development.entry", "Change" ) }: ${ category }${ start === "" ? "" : ` · ${ start }` }`;
        };
        // What an entry shows beside its text, written whole so that the template reads one list: the marks make a state visible
        // in words, as a colour alone would not.
        const refreshRow = ( row, categories ) => {
            row.options = categories.map( ( id ) => ( { id: id, text: label( `studio.development.categories.${ id }`, id ), selected: id === row.draftCategory } ) );
            row.categoryText = label( `studio.development.categories.${ row.draftCategory }`, row.draftCategory );
            row.edited = row.draftCategory !== row.category || row.draftBg !== row.textBg || row.draftEn !== row.textEn || row.draftDropped !== row.dropped;
            row.marks = [
                [ "dropped", row.draftDropped, "studio.development.mark-dropped", "Dropped" ],
                [ "flagged", row.flagged, "studio.development.mark-flagged", "To check" ],
                [ "missing-bg", isBlank( row.draftBg ), "studio.development.mark-missing-bg", "Bulgarian text missing" ],
                [ "missing-en", isBlank( row.draftEn ), "studio.development.mark-missing-en", "English text missing" ],
                [ "edited", row.edited, "studio.development.mark-edited", "Corrected, not saved yet" ]
            ].filter( ( [ , present ] ) => present ).map( ( [ id, , key, fallback ] ) => ( { id: id, text: label( key, fallback ) } ) );
            return row;
        };
        const rowOf = ( entry, categories ) => refreshRow( {
            id: String( entry.id ),
            revision: entry.revision,
            category: String( entry.category ),
            textBg: nullable( entry.textBg ),
            textEn: nullable( entry.textEn ),
            dropped: entry.dropped === true,
            flagged: entry.flagged === true,
            heading: headingOf( entry ),
            // Focus lands here when "Show more" draws the entry first among those it adds.
            headingId: `ti-development-entry-${ entry.id }`,
            originText: label( `studio.development.origins.${ entry.origin }`, String( entry.origin ) ),
            targetText: targetText( entry.target ),
            before: nullable( entry.before ),
            after: nullable( entry.after ),
            // An entry an editor added has neither: two empty values say nothing, so they are not drawn.
            hasValues: nullable( entry.before ) !== "" || nullable( entry.after ) !== "",
            bgId: `ti-development-bg-${ entry.id }`,
            enId: `ti-development-en-${ entry.id }`,
            categoryId: `ti-development-category-${ entry.id }`,
            droppedId: `ti-development-dropped-${ entry.id }`,
            draftCategory: String( entry.category ),
            draftBg: nullable( entry.textBg ),
            draftEn: nullable( entry.textEn ),
            draftDropped: entry.dropped === true,
            options: [],
            marks: [],
            categoryText: "",
            edited: false
        }, categories );
        // A conflict as the section lists it: the item by its key, each field that differs with its value on each side, the person's side being
        // development's item as it is now, which both choices act on, and its two choices, each named by the item, so that a column of "Keep
        // mine" read apart from the list tells the items apart. A side that lacks the field says so in words, never by a blank cell.
        const sideText = ( text ) => ( text === null || text === undefined ) ? label( "studio.development.conflict-absent", "(not there)" ) : String( text );
        const conflictRowOf = ( conflict ) => {
            const id = String( conflict.id );
            const key = String( conflict.key );
            const fields = ( Array.isArray( conflict.fields ) ? conflict.fields : [] ).map( ( field, index ) => ( { id: index, name: String( field.name ),
                base: sideText( field.base ), upstream: sideText( field.upstream ), now: sideText( field.now ) } ) );
            return {
                id: id,
                key: key,
                // Both sent back as they came: the data layer checks the approved side against the item and its revision, `null` being an item
                // development lacks. By the revision alone, another item put under the same key could match it.
                item: ( conflict.item === null || conflict.item === undefined ) ? null : Number( conflict.item ),
                revision: ( conflict.revision === null || conflict.revision === undefined ) ? null : Number( conflict.revision ),
                heading: `${ label( "studio.development.conflict-item", "Item" ) }: ${ key }`,
                headingId: `ti-development-conflict-${ id }`,
                fields: fields,
                hasFields: fields.length > 0,
                noFields: fields.length === 0,
                approvedId: `ti-development-keep-approved-${ id }`,
                mineId: `ti-development-keep-mine-${ id }`,
                approvedText: `${ label( "studio.development.keep-approved", "Keep the approved" ) }: ${ key }`,
                mineText: `${ label( "studio.development.keep-mine", "Keep mine" ) }: ${ key }`
            };
        };
        return {
            busy: true,
            loaded: false,
            versions: [],
            // The spec whose version is open, or "" for the list.
            selected: "",
            reading: false,
            statusText: "",
            // A save is in flight: a second press would send the same corrections twice, the second against revisions the first has moved.
            saving: false,
            detailTitle: "",
            releaseLine: "",
            submitLine: "",
            conflictsLine: "",
            noteText: "",
            version: "",
            editable: false,
            categories: [],
            entries: [],
            // The changelog comes a page at a time (plan 9b's final review, I2): drawn whole, a change to every entry of CL011 was 39,005 forms on
            // one screen. `pages` is how many are drawn, which a save or a choice reads again so that nobody loses their place; `nextOffset` is
            // where the next page starts, `entriesTotal` how many entries the changelog holds, and `attention` how many of all of them lack a
            // translation or are flagged. `loadingMore` holds "Show more" while its page is on its way.
            pages: 1,
            nextOffset: 0,
            entriesTotal: 0,
            attention: { missing: 0, flagged: 0 },
            entriesCountText: "",
            loadingMore: false,
            // The entries the person has queued to add, kept like the corrections until the save: each `{ id, category, categoryText, textBg, textEn }`.
            additions: [],
            addCategory: "",
            addOptions: [],
            addBg: "",
            addEn: "",
            // Whether the person submits at all: an editor.
            submitter: false,
            // The development versions the person may submit now, each `{ version, spec, specText, inputId, checked }`. What is ticked is kept
            // across a read of the list, by version, so that a refresh loses no choice.
            candidates: [],
            summaryBg: "",
            summaryEn: "",
            // The last submission's refusal, and one line per reason, each on its version.
            submitRefusal: "",
            submitReasons: [],
            blocking: [],
            warnings: [],
            blockingTitle: "",
            warningsTitle: "",
            moreBlockingText: "",
            moreWarningsText: "",
            // The open version's conflicts with approved changes, as `conflictRowOf` lays them out, and whether this person may settle them.
            conflicts: [],
            conflictsEditable: false,
            // Whether the last read of the conflicts was answered: an empty list after a failed one is not "none left".
            conflictsRead: true,

            init() {
                whenInitialized( this, () => this.load() );
            },

            // The list, read again without hiding what is open.
            load() {
                return Alpine.store( "tiApplication" ).sendRequest( "/app/development" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    const listed = Array.isArray( data.versions ) ? data.versions : [];
                    this.versions = listed.map( ( one ) => ( {
                        spec: String( one.spec ),
                        specText: specTextOf( one ),
                        kindText: kindTextOf( one.kind ),
                        baseText: ( one.base === null || one.base === undefined ) ? label( "studio.development.no-base", "none" ) : String( one.base ),
                        releaseText: releaseText( one.release ),
                        anomaliesText: anomaliesTextOf( one.anomalies || { blocking: 0, warning: 0 } ),
                        uploadText: uploadText( one.lastUpload ),
                        openText: `${ label( "studio.development.open", "Open" ) } ${ String( one.spec ) }`
                    } ) );
                    const chosen = new Set( this.candidates.filter( ( one ) => one.checked ).map( ( one ) => one.version ) );
                    this.submitter = data.submitter === true;
                    // Each checkbox is labelled by its spec, so that a screen reader tells the choices apart.
                    this.candidates = listed.filter( ( one ) => one.submittable === true ).map( ( one, index ) => ( { version: String( one.version ), spec: String( one.spec ),
                        specText: specTextOf( one ), inputId: `ti-development-candidate-${ index }`, checked: chosen.has( String( one.version ) ) } ) );
                    this.loaded = true;
                    this.busy = false;
                } ).catch( ( error ) => {
                    this.busy = false;
                    reportFailure( error );
                } );
            },

            showsList() {
                return this.loaded && this.selected === "";
            },

            showsDetail() {
                return this.loaded && this.selected !== "";
            },

            hasVersions() {
                return this.versions.length > 0;
            },

            hasNoVersions() {
                return this.versions.length === 0;
            },

            isEditable() {
                return this.editable;
            },

            isReadOnly() {
                return !this.editable;
            },

            hasNote() {
                return this.noteText !== "";
            },

            hasEntries() {
                return this.entries.length > 0;
            },

            hasNoEntries() {
                return this.entries.length === 0;
            },

            hasBlocking() {
                return this.blocking.length > 0;
            },

            hasWarnings() {
                return this.warnings.length > 0;
            },

            hasMoreBlocking() {
                return this.moreBlockingText !== "";
            },

            hasMoreWarnings() {
                return this.moreWarningsText !== "";
            },

            hasNoAnomalies() {
                return this.blocking.length === 0 && this.warnings.length === 0;
            },

            // Something to send: a row corrected, or an entry queued to add.
            hasChanges() {
                return this.entries.some( ( row ) => row.edited ) || this.additions.length > 0;
            },

            // Anything the person has put in and the screen would lose by leaving or being read again: what there is to send, and text typed in
            // the add form but not yet added.
            isDirty() {
                return this.hasChanges() || !isBlank( this.addBg ) || !isBlank( this.addEn );
            },

            hasQueued() {
                return this.additions.length > 0;
            },

            // An entry to add needs a category and some text in one language at least; the data layer would take none, and a change that says
            // nothing in either language is not worth a row.
            cannotAdd() {
                return this.saving || this.addCategory === "" || ( isBlank( this.addBg ) && isBlank( this.addEn ) );
            },

            // The form's category list, with the one chosen marked: a `<select>` cannot take its chosen option from a comparison in the template.
            refreshAddOptions() {
                this.addOptions = this.categories.map( ( id ) => ( { id: id, text: label( `studio.development.categories.${ id }`, id ), selected: id === this.addCategory } ) );
            },

            setAddCategory( value ) {
                this.addCategory = String( value );
                this.refreshAddOptions();
            },

            setAddText( field, value ) {
                this[ field === "textBg" ? "addBg" : "addEn" ] = String( value );
            },

            // Queues what the form holds, to be saved with the corrections in the one request; nothing is written yet.
            addEntry() {
                if ( this.cannotAdd() ) {
                    return;
                }
                this.additions.push( { id: `added-${ ++additionCounter }`, category: this.addCategory, categoryText: label( `studio.development.categories.${ this.addCategory }`, this.addCategory ),
                    textBg: this.addBg, textEn: this.addEn, removeId: `ti-development-remove-added-${ additionCounter }`,
                    removeText: `${ label( "studio.development.remove-queued", "Remove" ) }: ${ label( `studio.development.categories.${ this.addCategory }`, this.addCategory ) } ${ ( isBlank( this.addBg ) ? this.addEn : this.addBg ).trim().slice( 0, 40 ) }` } );
                this.addBg = "";
                this.addEn = "";
                // The button is disabled now the form is clear, and focus left on a disabled button falls to the page (WCAG 2.4.3): back to the
                // first text field, to go on with the next one.
                this.focusOn( "ti-development-add-bg" );
            },

            // Takes one out of the queue, and puts focus on the next one's Remove, or the one before it, or the form's first field when none is left.
            removeQueued( id ) {
                const at = this.additions.findIndex( ( one ) => one.id === id );
                this.additions = this.additions.filter( ( one ) => one.id !== id );
                const next = this.additions[ at ] || this.additions[ at - 1 ] || null;
                this.focusOn( next === null ? "ti-development-add-category" : next.removeId );
            },

            cannotSave() {
                return this.saving || !this.hasChanges();
            },

            cannotDiscard() {
                return this.saving || !this.isDirty();
            },

            isSaving() {
                return this.saving;
            },

            isSubmitter() {
                return this.submitter;
            },

            hasCandidates() {
                return this.candidates.length > 0;
            },

            hasNoCandidates() {
                return this.candidates.length === 0;
            },

            hasSubmitRefusal() {
                return this.submitRefusal !== "";
            },

            setCandidate( version, checked ) {
                const one = this.candidates.find( ( candidate ) => candidate.version === version );
                if ( one ) {
                    one.checked = Boolean( checked );
                }
            },

            setSummary( language, value ) {
                this[ language === "bg" ? "summaryBg" : "summaryEn" ] = String( value );
            },

            // A version chosen at least, and the summary in both languages, which the server requires too.
            cannotSubmit() {
                return this.saving || !this.candidates.some( ( one ) => one.checked ) || isBlank( this.summaryBg ) || isBlank( this.summaryEn );
            },

            // Sends the chosen versions as one release, once: the guard holds until the new release is opened or, refused, until the list is
            // read again. Accepted, the screen opens the release with focus on its title; refused, what was chosen and typed stays as it was.
            submit() {
                if ( this.cannotSubmit() ) {
                    return;
                }
                this.saving = true;
                this.submitRefusal = "";
                this.submitReasons = [];
                this.statusText = label( "studio.development.submitting", "Submitting…" );
                const body = { versions: this.candidates.filter( ( one ) => one.checked ).map( ( one ) => one.version ), summary: { bg: this.summaryBg, en: this.summaryEn } };
                Alpine.store( "tiApplication" ).sendRequest( "/app/release-submit", "POST", body ).then( ( result ) => {
                    const release = String( ( result && result.data && result.data.release ) || "" );
                    // Sent: nothing is left to send again while the next screen is on its way.
                    this.candidates.forEach( ( one ) => {
                        one.checked = false;
                    } );
                    this.summaryBg = "";
                    this.summaryEn = "";
                    this.statusText = "";
                    openScreenFocused( `release?id=${ encodeURIComponent( release ) }`, [ "ti-release-title" ] );
                } ).catch( ( error ) => {
                    this.refusedSubmission( error );
                    return this.load();
                } ).finally( () => {
                    this.saving = false;
                } );
            },

            // A submission refused: the reason in the status line, every reason the server gave listed on its version, and focus on the list,
            // which is where the person reads what to mend.
            refusedSubmission( error ) {
                const data = error && error.exception && error.exception.data;
                const formatted = Alpine.store( "tiApplication" ).formatException( error );
                const specTexts = new Map( this.versions.map( ( one ) => [ one.spec, one.specText ] ) );
                this.submitRefusal = String( formatted.details || formatted.message || "" ) || label( "studio.development.submit-refused", "The submission was refused" );
                this.submitReasons = reasonLines( data && data.reasons, specTexts );
                this.statusText = this.submitRefusal;
                reportFailure( error );
                focusFirst( this, [ "ti-development-submit-refused" ] );
            },

            // Opens a spec's version, and reads it: its anomalies, its entries, and whether it can be submitted.
            open( spec ) {
                this.selected = String( spec );
                this.statusText = "";
                return this.read().then( () => this.focusOn( "ti-development-version-title" ) );
            },

            // Moves focus to an element once the screen has drawn it. The button that was pressed to get here is gone by then (the template
            // swaps the list for the version and back), and focus left on a removed element falls back to the page: a keyboard or screen
            // reader user would start again from the top (WCAG 2.4.3).
            focusOn( id ) {
                this.$nextTick( () => {
                    const element = document.getElementById( id );
                    if ( element ) {
                        element.focus();
                    }
                } );
            },

            // Back to the list. Corrections not saved are not dropped without being asked: the person saves or discards them first. Not while a
            // write is in flight: its answer reads the version again, and with none open that read failed and was reported as a failure.
            back() {
                if ( this.saving ) {
                    return undefined;
                }
                if ( this.isDirty() ) {
                    this.statusText = label( "studio.development.save-first", "Save or discard your corrections first." );
                    return undefined;
                }
                this.selected = "";
                this.statusText = "";
                this.entries = [];
                this.layConflicts( null );
                return this.load().then( () => this.focusOn( "ti-development-list-title" ) );
            },

            // One page of the open version's changelog, with everything else the version view says, from `offset` on.
            readPage( offset ) {
                return Alpine.store( "tiApplication" ).sendRequest( `/app/development-version?spec=${ encodeURIComponent( this.selected ) }&offset=${ Number( offset ) }` )
                    .then( ( result ) => ( result && result.data && typeof result.data === "object" ) ? result.data : {} );
            },

            // Reads the open version, `pages` pages of its changelog, and its conflicts when it has any, settled either way: a write holds its
            // guard until all are in, so that the count, the submit line and the section say the same. A save or a choice reads again as many
            // pages as were drawn, so that the entry just corrected on a later page is still on the screen; opening a version reads the first.
            read( pages = 1 ) {
                this.reading = true;
                const more = ( count ) => ( count >= pages || !this.hasMoreEntries() ) ? Promise.resolve() : this.readPage( this.nextOffset ).then( ( data ) => {
                    this.append( data );
                    return more( count + 1 );
                } );
                return this.readPage( 0 ).then( ( data ) => {
                    this.lay( data );
                    return more( 1 ).then( () => {
                        if ( Number( data.conflicts || 0 ) > 0 ) {
                            return this.readConflicts();
                        }
                        // The version itself says it has none: that is a read that found none.
                        this.conflictsRead = true;
                        this.layConflicts( null );
                        return undefined;
                    } );
                } ).then( () => {
                    this.reading = false;
                } ).catch( ( error ) => {
                    this.reading = false;
                    this.selected = "";
                    reportFailure( error );
                } );
            },

            hasMoreEntries() {
                return this.nextOffset < this.entriesTotal;
            },

            cannotShowMore() {
                return this.saving || this.reading || this.loadingMore;
            },

            // How many entries are drawn, of how many, and how many of all of them need attention: what an editor works through is counted
            // over the whole changelog, not over the pages drawn.
            countEntries() {
                this.entriesCountText = `${ label( "studio.development.entries-shown", "Shown" ) } ${ this.entries.length } ${ label( "studio.development.entries-of", "of" ) } `
                    + `${ this.entriesTotal } · ${ label( "studio.development.entries-missing", "missing a translation" ) }: ${ this.attention.missing } · `
                    + `${ label( "studio.development.entries-flagged", "to check" ) }: ${ this.attention.flagged }`;
            },

            // What a page says of the whole changelog, and where the next page starts.
            takePage( data, received ) {
                const attention = ( data.attention && typeof data.attention === "object" ) ? data.attention : {};
                this.entriesTotal = Number( data.total || 0 );
                this.attention = { missing: Number( attention.missing || 0 ), flagged: Number( attention.flagged || 0 ) };
                this.nextOffset = Number( data.offset || 0 ) + received;
                this.countEntries();
            },

            // Adds a later page's entries after those drawn, each once: an entry the changelog moved up between two reads is not drawn twice.
            // The rows already drawn are left as they are, with whatever the person has typed in them.
            append( data ) {
                const received = Array.isArray( data.entries ) ? data.entries : [];
                const drawn = new Set( this.entries.map( ( row ) => row.id ) );
                const fresh = received.map( ( entry ) => rowOf( entry, this.categories ) ).filter( ( row ) => !drawn.has( row.id ) );
                this.entries.push( ...fresh );
                this.pages += 1;
                this.takePage( data, received.length );
                return fresh;
            },

            // Draws the next page after the last, once: the guard holds until it is in. Focus moves to the first entry it adds, since the button
            // goes once the last page is drawn, and a keyboard or screen reader user reads on from where the new entries start (WCAG 2.4.3).
            showMore() {
                if ( this.cannotShowMore() || !this.hasMoreEntries() ) {
                    return undefined;
                }
                this.loadingMore = true;
                this.statusText = label( "studio.development.show-more-loading", "Loading more changes…" );
                return this.readPage( this.nextOffset ).then( ( data ) => {
                    const fresh = this.append( data );
                    this.statusText = label( "studio.development.shown-more", "More changes are added at the end of the list." );
                    this.focusOn( fresh.length > 0 ? fresh[ 0 ].headingId : "ti-development-changelog-title" );
                } ).catch( ( error ) => {
                    const formatted = Alpine.store( "tiApplication" ).formatException( error );
                    this.statusText = String( formatted.details || formatted.message || "" );
                    reportFailure( error );
                } ).finally( () => {
                    this.loadingMore = false;
                } );
            },

            // The open version's conflicts. A failed read leaves the section out and says so, without closing the version; `conflictsRead`
            // remembers it, so that an empty section is never taken for a version with none left.
            readConflicts() {
                return Alpine.store( "tiApplication" ).sendRequest( `/app/conflicts?version=${ encodeURIComponent( this.version ) }` ).then( ( result ) => {
                    this.conflictsRead = true;
                    this.layConflicts( ( result && result.data && typeof result.data === "object" ) ? result.data : {} );
                } ).catch( ( error ) => {
                    this.conflictsRead = false;
                    this.layConflicts( null );
                    reportFailure( error );
                } );
            },

            layConflicts( data ) {
                this.conflicts = ( data === null || !Array.isArray( data.conflicts ) ) ? [] : data.conflicts.map( conflictRowOf );
                this.conflictsEditable = data !== null && data.editable === true;
            },

            hasConflicts() {
                return this.conflicts.length > 0;
            },

            canResolve() {
                return this.conflictsEditable;
            },

            isConflictsReadOnly() {
                return !this.conflictsEditable;
            },

            // A choice changes the version's changelog, which is read again after it: a correction not saved yet would be lost with that read, so
            // it is saved or discarded first. Text typed in the add form and not yet added survives a read of the same version (`lay`).
            cannotResolve() {
                return this.saving || this.hasChanges();
            },

            mustSaveFirst() {
                return this.conflictsEditable && this.hasChanges();
            },

            // Puts focus where a settled conflict was: on the one that took its place, else the one before it, else, none being left, on the
            // version's title (WCAG 2.4.3).
            focusConflictAt( at ) {
                const next = this.conflicts[ at ] || this.conflicts[ at - 1 ] || null;
                this.focusOn( next === null ? "ti-development-version-title" : next.headingId );
            },

            // Settles one conflict by the side kept, once: the guard holds until the version and its conflicts are read again, so that the count
            // and the submit line say what is left. "Combined" is never sent: the data layer refuses it until plan 10.
            resolve( id, choose ) {
                const at = this.conflicts.findIndex( ( one ) => one.id === id );
                if ( this.cannotResolve() || !this.conflictsEditable || at < 0 || ( choose !== "upstream" && choose !== "current" ) ) {
                    return;
                }
                const one = this.conflicts[ at ];
                this.saving = true;
                this.statusText = label( "studio.development.resolving", "Settling…" );
                Alpine.store( "tiApplication" ).sendRequest( "/app/conflict-resolve", "POST", { conflict: one.id, choose: choose, item: one.item, revision: one.revision } )
                    .then( () => this.read( this.pages ).then( () => {
                        const kept = choose === "upstream" ? label( "studio.development.kept-approved", "Kept the approved for" ) : label( "studio.development.kept-mine", "Kept yours for" );
                        // None left is said only of a read that found none: an empty section after a failed read was announced as none left
                        // while the version still had one (CodeRabbit on PR 11).
                        const left = !this.conflictsRead ? ` ${ label( "studio.development.conflicts-unread", "The conflicts could not be read again: open the version again to see what is left." ) }`
                            : this.conflicts.length === 0 ? ` ${ label( "studio.development.conflicts-none-left", "No conflicts are left." ) }` : "";
                        this.statusText = `${ kept } ${ one.key }.${ left }`;
                        this.focusConflictAt( at );
                    } ) )
                    .catch( ( error ) => this.refusedChoice( error, at ) )
                    .finally( () => {
                        this.saving = false;
                    } );
            },

            // A choice refused. Made on an item that has changed since, it carries the conflict as it is now, which is shown in its place with focus
            // on it, to be chosen again; settled meanwhile, the version and its conflicts are read again. Any other refusal is the framework's
            // notification, and its reason in the status line, with focus on the section.
            refusedChoice( error, at ) {
                const data = error && error.exception && error.exception.data;
                const stale = data && data.details === "studio.refused.stale" && data.conflict !== undefined && data.conflict !== null;
                if ( stale && typeof data.conflict === "object" ) {
                    const index = this.conflicts.findIndex( ( row ) => row.id === String( data.conflict.id ) );
                    if ( index >= 0 ) {
                        this.conflicts[ index ] = conflictRowOf( data.conflict );
                        this.statusText = label( "studio.development.conflict-stale", "This conflict changed after you opened it: its newer state is shown. Choose again." );
                        this.focusOn( this.conflicts[ index ].headingId );
                        return undefined;
                    }
                }
                if ( stale || ( data && data.details === "studio.refused.conflict-settled" ) ) {
                    return this.read( this.pages ).then( () => {
                        this.statusText = label( "studio.development.conflict-gone", "This conflict was settled already." );
                        this.focusConflictAt( at );
                    } );
                }
                const formatted = Alpine.store( "tiApplication" ).formatException( error );
                this.statusText = String( formatted.details || formatted.message || "" );
                reportFailure( error );
                this.focusOn( this.hasConflicts() ? "ti-development-conflicts-title" : "ti-development-version-title" );
                return undefined;
            },

            // Lays out one version: the facts above its changelog, the anomalies blocking first, and a row for each entry.
            lay( data ) {
                const list = ( value ) => Array.isArray( value ) ? value : [];
                const anomalies = list( data.anomalies );
                const blocking = anomalies.filter( ( one ) => one.level === "blocking" );
                const warnings = anomalies.filter( ( one ) => one.level !== "blocking" );
                const more = ( count ) => count > ANOMALIES_SHOWN ? `${ label( "studio.upload.more", "More not shown:" ) } ${ count - ANOMALIES_SHOWN }` : "";
                // This version's blockers, then another version's of its release, said apart and without naming it.
                const blockers = [ ...list( data.blockers ).map( ( rule ) => label( `studio.development.blocker.${ rule }`, String( rule ) ) ),
                    ...list( data.elsewhere ).map( ( rule ) => label( `studio.development.blocker-elsewhere.${ rule }`, String( rule ) ) ) ];
                const release = ( data.release && typeof data.release === "object" ) ? data.release : null;
                // The add form keeps what was typed in it across a read of the same version, as after a save: a text started and not yet added is
                // not the save's to throw away. Another version is another form.
                const sameVersion = this.version === String( data.version || "" );
                this.version = String( data.version || "" );
                this.categories = list( data.categories ).map( String );
                this.editable = data.editable === true;
                this.detailTitle = `${ label( "studio.development.version-title", "Development version of" ) } ${ specTextOf( { spec: data.spec, name: data.name } ) } · ${ kindTextOf( data.kind ) }`;
                this.releaseLine = `${ label( "studio.development.col-release", "Release" ) }: ${ releaseText( release ) }`;
                this.submitLine = data.canSubmit === true ? label( "studio.development.submit-yes", "It can be submitted for review." )
                    : `${ label( "studio.development.submit-no", "It cannot be submitted for review:" ) } ${ blockers.join( ", " ) }.`;
                this.conflictsLine = `${ label( "studio.development.conflicts", "Open conflicts with approved changes" ) }: ${ Number( data.conflicts || 0 ) }`;
                this.noteText = this.editable ? "" : ( release !== null && release.status === "review"
                    ? label( "studio.development.under-review", "The version is with the approver: its changelog is not changed until it is returned." )
                    : label( "studio.development.read-only", "You can read this changelog, not change it." ) );
                this.blocking = blocking.slice( 0, ANOMALIES_SHOWN ).map( anomalyLine );
                this.warnings = warnings.slice( 0, ANOMALIES_SHOWN ).map( anomalyLine );
                this.blockingTitle = `${ label( "studio.upload.blocking", "Blocking" ) } (${ blocking.length })`;
                this.warningsTitle = `${ label( "studio.upload.warnings", "Warnings" ) } (${ warnings.length })`;
                this.moreBlockingText = more( blocking.length );
                this.moreWarningsText = more( warnings.length );
                this.entries = list( data.entries ).map( ( entry ) => rowOf( entry, this.categories ) );
                this.pages = 1;
                this.takePage( data, list( data.entries ).length );
                // A version read afresh has nothing queued: a save has just written what was.
                this.additions = [];
                if ( !sameVersion ) {
                    this.addBg = "";
                    this.addEn = "";
                    this.addCategory = this.categories.length > 0 ? this.categories[ 0 ] : "";
                } else if ( !this.categories.includes( this.addCategory ) ) {
                    this.addCategory = this.categories.length > 0 ? this.categories[ 0 ] : "";
                }
                this.refreshAddOptions();
            },

            rowOf( id ) {
                return this.entries.find( ( row ) => row.id === id ) || null;
            },

            setCategory( id, value ) {
                const row = this.rowOf( id );
                if ( row !== null ) {
                    row.draftCategory = String( value );
                    refreshRow( row, this.categories );
                }
            },

            setText( id, field, value ) {
                const row = this.rowOf( id );
                if ( row !== null ) {
                    row[ field === "textBg" ? "draftBg" : "draftEn" ] = String( value );
                    refreshRow( row, this.categories );
                }
            },

            setDropped( id, checked ) {
                const row = this.rowOf( id );
                if ( row !== null ) {
                    row.draftDropped = Boolean( checked );
                    refreshRow( row, this.categories );
                }
            },

            discard() {
                for ( const row of this.entries ) {
                    Object.assign( row, { draftCategory: row.category, draftBg: row.textBg, draftEn: row.textEn, draftDropped: row.dropped } );
                    refreshRow( row, this.categories );
                }
                this.additions = [];
                this.addBg = "";
                this.addEn = "";
                this.statusText = label( "studio.development.discarded", "The corrections are discarded." );
            },

            // The corrections, each of an entry that has changed and naming the revision it was read at, with only the fields that changed.
            corrections() {
                const edits = this.entries.filter( ( row ) => row.edited ).map( ( row ) => {
                    const correction = { entry: row.id, revision: row.revision };
                    if ( row.draftCategory !== row.category ) {
                        correction.category = row.draftCategory;
                    }
                    if ( row.draftBg !== row.textBg ) {
                        correction.textBg = wire( row.draftBg );
                    }
                    if ( row.draftEn !== row.textEn ) {
                        correction.textEn = wire( row.draftEn );
                    }
                    if ( row.draftDropped !== row.dropped ) {
                        correction.dropped = row.draftDropped;
                    }
                    return correction;
                } );
                // The entries to add go in the same request: one save, all or nothing.
                return [ ...edits, ...this.additions.map( ( one ) => ( { add: { category: one.category, textBg: wire( one.textBg ), textEn: wire( one.textEn ) } } ) ) ];
            },

            save() {
                if ( this.cannotSave() ) {
                    if ( !this.saving ) {
                        this.statusText = label( "studio.development.nothing-to-save", "There are no corrections to save." );
                    }
                    return;
                }
                this.saving = true;
                this.statusText = label( "studio.development.saving", "Saving…" );
                // The guard holds until the version is read again, as the Settings screen's does: released on the answer, it let a second
                // save go out against revisions the first had moved. It is read again as far as it was drawn, so that an entry corrected on a
                // later page stays on the screen with its saved text.
                Alpine.store( "tiApplication" ).sendRequest( "/app/changelog-save", "POST", { version: this.version, corrections: this.corrections() } )
                    .then( () => this.read( this.pages ).then( () => {
                        this.statusText = label( "studio.development.saved", "The corrections are saved." );
                    } ) )
                    .catch( ( error ) => this.refused( error ) )
                    .finally( () => {
                        this.saving = false;
                    } );
            },

            // A save refused. A stale one carries the entry as it is now, or that it is gone: it replaces the entry that was edited, and the
            // other corrections stay as they were typed. Any other refusal is the framework's notification, and its reason in the status line.
            refused( error ) {
                const data = error && error.exception && error.exception.data;
                if ( data && data.details === "studio.refused.stale" && data.entry !== undefined && data.entry !== null ) {
                    const id = typeof data.entry === "object" ? String( data.entry.id ) : String( data.entry );
                    const at = this.entries.findIndex( ( row ) => row.id === id );
                    if ( typeof data.entry === "object" && at >= 0 ) {
                        this.entries[ at ] = rowOf( data.entry, this.categories );
                        this.statusText = label( "studio.development.stale-changed", "This change was altered after you opened it." );
                        return;
                    }
                    if ( at >= 0 ) {
                        this.entries.splice( at, 1 );
                        this.countEntries();
                        this.statusText = label( "studio.development.stale-gone", "This change is gone." );
                        return;
                    }
                }
                const formatted = Alpine.store( "tiApplication" ).formatException( error );
                this.statusText = String( formatted.details || formatted.message || "" );
                reportFailure( error );
            }
        };
    };

    // A release's versions in a line: each spec with its number, or its stage where it has none yet.
    const versionsTextOf = ( versions ) => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const list = Array.isArray( versions ) ? versions : [];
        return list.length === 0 ? label( "studio.releases.no-versions", "no versions left" )
            : list.map( ( one ) => `${ specTextOf( one ) } ${ one.number === null || one.number === undefined ? label( `studio.release.stage.${ one.stage }`, String( one.stage ) ) : String( one.number ) }` )
                .join( " + " );
    };

    /**
     * Releases: every release the person may see, those returned to them first. Each opens the release screen, with focus on its title;
     * coming back from it puts focus on the Open that was pressed.
     *
     * @returns {Object}
     */
    const configureReleases = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        // The last round in words: its number, who submitted it and when, the decision, and how many comments came with it.
        const roundText = ( round ) => round === null || round === undefined ? label( "studio.releases.no-round", "Never submitted" ) : [
            `${ label( "studio.releases.round", "Round" ) } ${ Number( round.number ) }`,
            `${ label( "studio.releases.submitted-by", "submitted by" ) } ${ String( round.submittedBy ) }, ${ String( round.submittedAtText ) }`,
            round.decision === null || round.decision === undefined ? label( "studio.releases.awaiting", "awaiting a decision" ) : label( `studio.releases.decision.${ round.decision }`, String( round.decision ) ),
            `${ label( "studio.releases.comments", "comments:" ) } ${ Number( round.comments || 0 ) }`
        ].join( " · " );
        const rowOf = ( one ) => {
            const id = String( one.id );
            const versionsText = versionsTextOf( one.versions );
            const statusText = label( `studio.releases.status.${ one.status }`, String( one.status ) );
            const lastRound = roundText( one.round );
            return { id: id, versionsText: versionsText, statusText: statusText, summaryText: String( one.summaryText || "" ),
                summaryLanguage: one.summaryLanguage === "en" ? "en" : "bg", roundText: lastRound,
                returnedToMe: one.returnedToMe === true, openId: `ti-releases-open-${ id }`,
                // Named by its row, so that a list of buttons read apart from the table tells them apart (WCAG 2.4.6), and starting with the
                // visible word (WCAG 2.5.3).
                openText: `${ label( "studio.releases.open", "Open" ) }: ${ versionsText } · ${ statusText } · ${ lastRound }` };
        };
        return {
            busy: true,
            loaded: false,
            mine: [],
            others: [],

            init() {
                whenInitialized( this, () => this.load() );
            },

            load() {
                return Alpine.store( "tiApplication" ).sendRequest( "/app/releases" ).then( ( result ) => {
                    const data = ( result && result.data && typeof result.data === "object" ) ? result.data : {};
                    const rows = ( Array.isArray( data.releases ) ? data.releases : [] ).map( rowOf );
                    this.mine = rows.filter( ( one ) => one.returnedToMe );
                    this.others = rows.filter( ( one ) => !one.returnedToMe );
                    this.loaded = true;
                    this.busy = false;
                    takeArrival( this );
                } ).catch( ( error ) => {
                    this.busy = false;
                    reportFailure( error );
                } );
            },

            hasNone() {
                return this.loaded && this.mine.length === 0 && this.others.length === 0;
            },

            hasMine() {
                return this.mine.length > 0;
            },

            hasOthers() {
                return this.others.length > 0;
            },

            open( id ) {
                openScreenFocused( `release?id=${ encodeURIComponent( id ) }`, [ "ti-release-title" ] );
            }
        };
    };

    /**
     * One release, as its editor works on it: its versions, its rounds with the approver's comments and the changelogs submitted, and the
     * editor's actions. Withdrawing a version is asked in the page first, naming the version and saying whether the release is then
     * abandoned, since the screen does not undo it. While a write is in flight every control is held, and a second press sends nothing;
     * the guard holds until the release is read again. A refusal lists every reason the server gave, each on its version.
     *
     * @returns {Object}
     */
    const configureRelease = () => {
        const label = ( key, fallback ) => Alpine.store( "tiApplication" ).getLabel( key, fallback );
        const nullable = ( text ) => ( text === null || text === undefined ) ? "" : String( text );
        const isBlank = ( text ) => text.trim() === "";
        const targetText = ( target ) => ( target === null || target === undefined ) ? "" : `${ String( target.kind ) } ${ String( target.identity || "" ) }`.trim();
        // An entry of a changelog as submitted, read only: its category, what it concerns, its texts, and its states said in words.
        const entryOf = ( entry ) => ( {
            id: String( entry.id ),
            heading: `${ label( `studio.development.categories.${ entry.category }`, String( entry.category ) ) }${ targetText( entry.target ) === "" ? "" : ` · ${ targetText( entry.target ) }` }`,
            originText: label( `studio.development.origins.${ entry.origin }`, String( entry.origin ) ),
            before: nullable( entry.before ),
            after: nullable( entry.after ),
            textBg: nullable( entry.textBg ),
            textEn: nullable( entry.textEn ),
            marks: [
                [ "dropped", entry.dropped === true, "studio.development.mark-dropped", "Dropped" ],
                [ "missing-bg", isBlank( nullable( entry.textBg ) ), "studio.development.mark-missing-bg", "Bulgarian text missing" ],
                [ "missing-en", isBlank( nullable( entry.textEn ) ), "studio.development.mark-missing-en", "English text missing" ]
            ].filter( ( [ , present ] ) => present ).map( ( [ id, , key, fallback ] ) => ( { id: id, text: label( key, fallback ) } ) )
        } );
        // What a comment is on, in words: the release, a version, or one change or item of it.
        const aboutText = ( comment ) => {
            if ( comment.spec === null || comment.spec === undefined ) {
                return label( "studio.release.on-release", "on the release" );
            }
            const spec = specTextOf( comment );
            if ( comment.target === null || comment.target === undefined ) {
                return `${ label( "studio.release.on-version", "on" ) } ${ spec }`;
            }
            return String( comment.target ).startsWith( "changelog:" ) ? `${ label( "studio.release.on-change", "on a change of" ) } ${ spec }: ${ nullable( comment.targetText ) }`
                : `${ label( "studio.release.on-version", "on" ) } ${ spec }: ${ nullable( comment.targetText ) }`;
        };
        const roundOf = ( round ) => ( {
            number: Number( round.number ),
            heading: `${ label( "studio.release.round", "Round" ) } ${ Number( round.number ) }`,
            submittedText: `${ label( "studio.release.submitted-by", "Submitted by" ) } ${ nullable( round.submittedBy ) }, ${ nullable( round.submittedAtText ) }`,
            decisionText: round.decision === null || round.decision === undefined ? label( "studio.release.awaiting", "Awaiting the approver's decision." )
                : `${ label( `studio.release.decided.${ round.decision }`, String( round.decision ) ) } ${ nullable( round.decidedBy ) }, ${ nullable( round.decidedAtText ) }`,
            comments: ( Array.isArray( round.comments ) ? round.comments : [] ).map( ( comment ) => ( { id: String( comment.id ),
                lead: `${ nullable( comment.author ) }, ${ nullable( comment.atText ) } · ${ aboutText( comment ) }`, text: nullable( comment.text ) } ) ),
            noComments: !Array.isArray( round.comments ) || round.comments.length === 0,
            changelogs: ( Array.isArray( round.changelogs ) ? round.changelogs : [] ).map( ( changelog ) => {
                const entries = ( Array.isArray( changelog.entries ) ? changelog.entries : [] ).map( entryOf );
                const total = Number( changelog.total || 0 );
                return { id: `${ Number( round.number ) }-${ String( changelog.version ) }`, title: `${ specTextOf( changelog ) }: ${ label( "studio.release.changes", "changes" ) } (${ total })`,
                    entries: entries, empty: total === 0, hasMore: total > entries.length,
                    moreText: total > entries.length ? `${ label( "studio.release.more", "More not shown:" ) } ${ total - entries.length }` : "" };
            } )
        } );
        return {
            busy: true,
            loaded: false,
            missing: false,
            id: "",
            status: "",
            title: "",
            statusLine: "",
            createdLine: "",
            summaryBg: "",
            summaryEn: "",
            noteText: "",
            editable: false,
            canResubmit: false,
            versions: [],
            reasons: [],
            rounds: [],
            statusText: "",
            // A write is in flight: a second press would send it again.
            saving: false,
            // The version whose withdrawal is being asked about, or `null`.
            confirming: null,
            refusalText: "",
            refusalReasons: [],

            init() {
                this.id = String( Alpine.store( "tiToolbox" ).getUrlParam( "id" ) || "" );
                if ( this.id === "" ) {
                    this.busy = false;
                    this.missing = true;
                    return;
                }
                whenInitialized( this, () => this.load().then( () => takeArrival( this ) ) );
            },

            // Reads the release, settled either way: a write holds its guard on it.
            load() {
                return Alpine.store( "tiApplication" ).sendRequest( `/app/release?id=${ encodeURIComponent( this.id ) }` ).then( ( result ) => {
                    this.lay( ( result && result.data && typeof result.data === "object" ) ? result.data : {} );
                    this.loaded = true;
                    this.busy = false;
                } ).catch( ( error ) => {
                    this.busy = false;
                    reportFailure( error );
                } );
            },

            lay( data ) {
                const list = ( value ) => Array.isArray( value ) ? value : [];
                const summary = ( data.summary && typeof data.summary === "object" ) ? data.summary : {};
                this.status = String( data.status || "" );
                this.title = `${ label( "studio.release.of", "Release" ) }: ${ versionsTextOf( data.versions ) }`;
                this.statusLine = `${ label( "studio.release.status", "Status" ) }: ${ label( `studio.releases.status.${ this.status }`, this.status ) }`;
                this.createdLine = `${ label( "studio.release.created", "Created" ) }: ${ nullable( data.createdAtText ) }`;
                this.summaryBg = nullable( summary.bg );
                this.summaryEn = nullable( summary.en );
                this.editable = data.editable === true;
                this.canResubmit = data.canResubmit === true;
                this.versions = list( data.versions ).map( ( one, index ) => {
                    const specText = specTextOf( one );
                    return { id: String( one.id ), spec: String( one.spec ), specText: specText, kindText: kindTextOf( one.kind ),
                        versionText: one.number === null || one.number === undefined ? label( `studio.release.stage.${ one.stage }`, String( one.stage ) ) : String( one.number ),
                        anomaliesText: anomaliesTextOf( one.anomalies || { blocking: 0, warning: 0 } ), conflictsText: String( Number( one.conflicts || 0 ) ),
                        canWithdraw: one.canWithdraw === true, abandons: one.abandons === true, buttonId: `ti-release-withdraw-${ index }`,
                        // Named by its row: a column of "Withdraw" read apart from the table tells the versions apart by nothing.
                        withdrawText: `${ label( "studio.release.withdraw", "Withdraw" ) }: ${ specText }` };
                } );
                this.reasons = reasonLines( data.reasons, new Map( this.versions.map( ( one ) => [ one.spec, one.specText ] ) ) );
                this.rounds = list( data.rounds ).map( roundOf ).reverse();
                // What the person may do here, when it is not the editor's actions on a returned release.
                this.noteText = this.status === "abandoned" ? label( "studio.release.abandoned", "The release was abandoned: nothing more is done with it." )
                    : this.editable && this.status === "review" ? label( "studio.release.under-review", "The release is with the approver: nothing is withdrawn or sent back until it is returned." )
                        : this.goesBack() ? "" : label( "studio.release.read-only", "You can read this release, not act on it." );
                // A version asked about that has left meanwhile is no longer asked about.
                if ( this.confirming !== null && !this.versions.some( ( one ) => one.id === this.confirming.id && one.canWithdraw ) ) {
                    this.confirming = null;
                }
            },

            isMissing() {
                return this.missing;
            },

            isSaving() {
                return this.saving;
            },

            hasNote() {
                return this.noteText !== "";
            },

            hasVersions() {
                return this.versions.length > 0;
            },

            hasNoVersions() {
                return this.versions.length === 0;
            },

            // The editor's section: a release of theirs returned to its editors (design §6.2).
            goesBack() {
                return this.editable && this.status === "returned";
            },

            cannotGoBack() {
                return this.goesBack() && !this.canResubmit;
            },

            hasRounds() {
                return this.rounds.length > 0;
            },

            hasNoRounds() {
                return this.rounds.length === 0;
            },

            isConfirming() {
                return this.confirming !== null;
            },

            confirmAbandons() {
                return this.confirming !== null && this.confirming.abandons;
            },

            confirmStays() {
                return this.confirming !== null && !this.confirming.abandons;
            },

            confirmTitle() {
                return this.confirming === null ? "" : `${ label( "studio.release.confirm-title", "Withdraw from the release" ) }: ${ this.confirming.specText }?`;
            },

            confirmYesText() {
                return this.confirming === null ? "" : `${ label( "studio.release.confirm-yes", "Yes, withdraw" ) }: ${ this.confirming.specText }`;
            },

            hasRefusal() {
                return this.refusalText !== "";
            },

            back() {
                if ( this.saving ) {
                    return;
                }
                openScreenFocused( "releases", [ `ti-releases-open-${ this.id }`, "ti-releases-list-title", "ti-releases-mine-title" ] );
            },

            // A write has landed: what the screen offered was read before it, so nothing is offered until the release is read again. A read
            // that failed after a resubmission left Resubmit and Withdraw on a release then under review (CodeRabbit on PR 11); `lay` gives them
            // back from a read, and opening the release again is the retry.
            landed() {
                this.editable = false;
                this.canResubmit = false;
                this.versions = this.versions.map( ( one ) => ( { ...one, canWithdraw: false } ) );
            },

            // Asks before withdrawing, in the page: the question names the version and says whether the release would be left empty.
            askWithdraw( id ) {
                const one = this.versions.find( ( version ) => version.id === id );
                if ( this.saving || !one || !one.canWithdraw ) {
                    return;
                }
                this.confirming = one;
                this.refusalText = "";
                this.refusalReasons = [];
                focusFirst( this, [ "ti-release-confirm-title" ] );
            },

            // Kept: nothing is sent, and focus goes back to the row's button, which is where the person was.
            keep() {
                if ( this.saving || this.confirming === null ) {
                    return;
                }
                const one = this.confirming;
                this.confirming = null;
                focusFirst( this, [ one.buttonId, "ti-release-versions-title" ] );
            },

            withdraw() {
                if ( this.saving || this.confirming === null ) {
                    return;
                }
                const one = this.confirming;
                this.saving = true;
                this.statusText = label( "studio.release.withdrawing", "Withdrawing…" );
                // The release asked about and the consequence the question stated go with it, and the write holds to both: by the version alone,
                // another editor's withdrawal in between made one confirmed as leaving the release abandon it. Refused so, the release is read
                // again, and the question asked again says what withdrawing does now.
                Alpine.store( "tiApplication" ).sendRequest( "/app/version-withdraw", "POST", { version: one.id, release: this.id, abandons: one.abandons } ).then( ( result ) => {
                    const abandoned = Boolean( result && result.data && result.data.abandoned );
                    this.confirming = null;
                    this.landed();
                    return this.load().then( () => {
                        this.statusText = `${ one.specText }: ${ abandoned ? label( "studio.release.withdrawn-abandoned", "withdrawn from the release, and the release, left with none, was abandoned." )
                            : label( "studio.release.withdrawn", "withdrawn from the release, and back in development." ) }`;
                        focusFirst( this, [ "ti-release-title" ] );
                    } );
                } ).catch( ( error ) => this.refused( error ) ).finally( () => {
                    this.saving = false;
                } );
            },

            resubmit() {
                if ( this.saving || !this.canResubmit ) {
                    return;
                }
                this.saving = true;
                this.refusalText = "";
                this.refusalReasons = [];
                this.statusText = label( "studio.release.resubmitting", "Resubmitting…" );
                Alpine.store( "tiApplication" ).sendRequest( "/app/release-resubmit", "POST", { release: this.id } ).then( ( result ) => {
                    const round = Number( ( result && result.data && result.data.round ) || 0 );
                    this.landed();
                    return this.load().then( () => {
                        this.statusText = `${ label( "studio.release.resubmitted", "Sent back for review as round" ) } ${ round }.`;
                        focusFirst( this, [ "ti-release-title" ] );
                    } );
                } ).catch( ( error ) => this.refused( error ) ).finally( () => {
                    this.saving = false;
                } );
            },

            // A write refused: its reason, and every reason a refused round gave, each on its version, with focus on them; the release is read
            // again, since what refused it is likely to have changed it.
            refused( error ) {
                const data = error && error.exception && error.exception.data;
                const formatted = Alpine.store( "tiApplication" ).formatException( error );
                this.confirming = null;
                this.refusalText = String( formatted.details || formatted.message || "" ) || label( "studio.release.refused", "Refused" );
                this.refusalReasons = reasonLines( data && data.reasons, new Map( this.versions.map( ( one ) => [ one.spec, one.specText ] ) ) );
                this.statusText = this.refusalText;
                reportFailure( error );
                focusFirst( this, [ "ti-release-refused" ] );
                return this.load();
            }
        };
    };

    document.addEventListener( "alpine:init", () => {
        Alpine.data( "tiStudioReleases", configureReleases );
        Alpine.data( "tiStudioRelease", configureRelease );
        Alpine.data( "tiStudioDevelopment", configureDevelopment );
        Alpine.data( "tiStudioUpload", configureUpload );
        Alpine.data( "tiStudioSettings", configureSettings );
        Alpine.data( "tiStudioEnvironment", configureEnvironment );
        Alpine.data( "tiStudioNav", configureStudioNav );
        Alpine.data( "tiStudioChrome", configureStudioChrome );
        Alpine.data( "tiStudioHome", configureStudioHome );
        Alpine.data( "tiStudioPeople", configurePeople );
    } );
} )();
