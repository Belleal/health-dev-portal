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
 * Accessibility in real Chromium (plan 8a, Task 9; design record §8.5, EN 301 549): every kind of page, in both languages
 * where it has two, is opened in a browser and checked by axe against WCAG 2.1 A and AA. A rule is never switched off and
 * no element is excluded: a violation is fixed in the page or the stylesheet that has it. The studio's staff screens are
 * checked signed in, in both languages (plan 9a, Task 7); Upload as an editor, also after a check and with a file refused for what to mend in
 * it, and Development, also with a changelog open and a change queued, with a long changelog's first page and its "Show more", with a
 * submission refused, with a version's blocking anomaly listed and with a version's conflicts open; Releases, and a returned release, also with a
 * withdrawal's question open and with a resubmission refused (plan 9b).
 */

const { after, before, describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
// A missing browser skips locally and fails in CI, as a missing seed does: a skipped check looks exactly like a passing one.
const { IN_CI, SEED, SEEDED, get, seedContent, startPortal } = require( "./support/server" );
const { grant, signIn } = require( "./support/staff" );
const { elementOf, pagesToCheck } = require( "./support/pages" );
const { conflicted, returnedRelease, withPortalData } = require( "./support/rounds" );
const { productionContent } = require( "./support/seed" );
const { openDatabase } = require( "@health-dev-portal/data/database" );
const { loadIntoDevelopment } = require( "@health-dev-portal/data/development" );
const { findVersion } = require( "@health-dev-portal/data/versions" );
const { createAnomaly } = require( "@health-dev-portal/spec-model/anomalies" );
const { addMaintenance, setStatus } = require( "@health-dev-portal/data/status" );
const { EVERY_SPEC, ROLE } = require( "@health-dev-portal/data/staff" );
const { codeListCsv } = require( "@health-dev-portal/spec-model/downloads" );
const paths = require( "#paths" );
const labels = require( "../studio/labels.json" ).studio;

const TAGS = [ "wcag2a", "wcag2aa", "wcag21a", "wcag21aa" ];
const SPEC = SEED.ePrescription.spec;
const SYNTHETIC_BLOCKING = "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9301, NULL, 'synthetic', 'blocking', 'A synthetic blocking anomaly', NULL, NULL, NULL, '{}' )";

describe( "Accessibility, in Chromium", { skip: !SEEDED && "the portal's seed is not built (npm run fixtures:fetch, then npm test)" }, () => {
    let portal = null;
    let browser = null;
    let page = null;
    let skip = null;
    let AxeBuilder = null;

    before( async () => {
        const { chromium } = require( "playwright" );
        AxeBuilder = require( "@axe-core/playwright" ).AxeBuilder;
        try {
            browser = await chromium.launch();
        } catch ( error ) {
            if ( IN_CI ) {
                throw new Error( "Chromium is not installed: CI runs `npx playwright install --with-deps chromium` first.", { cause: error } );
            }
            skip = "Chromium is not installed (npx playwright install chromium)";
            return;
        }
        portal = await startPortal();
        // Every state, so that axe measures each one's colour: the latest two in the band and the table, all four in the
        // history; and a window to come, in the band and on the status page (plan 8c, decision 6).
        const db = await openDatabase( `sqlite:${ portal.database }` );
        const update = ( environment, state, at ) => setStatus( db, { environment: environment, state: state, message: { bg: "Съобщение", en: "Message" },
            by: "a11y-test", at: new Date( at ) } );
        await update( "production", "maintenance", "2026-11-17T07:00:00Z" );
        await update( "test", "operational", "2026-11-17T07:30:00Z" );
        await update( "production", "degraded", "2026-11-17T08:00:00Z" );
        await update( "test", "outage", "2026-11-17T08:30:00Z" );
        await addMaintenance( db, { environment: "production", startsAt: new Date( "2099-11-20T20:00:00Z" ), endsAt: new Date( "2099-11-20T21:30:00Z" ),
            message: { bg: "Обновяване", en: "Upgrade" }, by: "a11y-test" } );
        await db.close();
        page = await ( await browser.newContext() ).newPage(); // axe opens a page of its own from the page's context
    } );

    after( async () => {
        if ( browser !== null ) {
            await browser.close();
        }
        if ( portal !== null ) {
            await portal.stop();
        }
    } );

    it( "finds no WCAG 2.1 AA violation on any kind of page", { timeout: 300000 }, async ( context ) => {
        if ( skip !== null ) {
            context.skip( skip );
            return;
        }
        // An element is found on the page rather than named here, so that this test needs no knowledge of the slugs.
        const element = elementOf( ( await get( paths.message( "bg", SPEC, SEED.ePrescription.production, "P001" ) ) ).text );
        assert.ok( element, "P001's tree links to its elements" );

        const found = [];
        for ( const [ address, status ] of pagesToCheck( element ) ) {
            const requested = new URL( address, portal.url ).href;
            const response = await page.goto( requested );
            // Without this a mistyped builder, a redirect or a 500 page would be analysed as the page meant, and pass.
            if ( response.status() !== status || response.url() !== requested ) {
                found.push( `${ address } answered ${ response.status() } at ${ response.url() }, expected ${ status } at ${ requested }` );
                continue;
            }
            const result = await new AxeBuilder( { page } ).withTags( TAGS ).analyze();
            for ( const one of result.violations ) {
                found.push( `${ address } ${ one.id }: ${ one.nodes.map( ( node ) => node.target.join( " " ) ).join( " | " ) }` );
            }
        }
        assert.deepEqual( found, [] );
    } );

    // The staff screens, full-page as a person opens them. The shell is `/studio/`; each screen's address is the view's, which
    // a browser asking for HTML is served as its page. The studio starts in Bulgarian, and `/language/en` switches it.
    it( "finds no WCAG 2.1 AA violation on the staff screens, signed in, in both languages", { timeout: 300000 }, async ( context ) => {
        if ( skip !== null ) {
            context.skip( skip );
            return;
        }
        for ( const username of [ "admin", "editor", "approver", "nobody" ] ) {
            await signIn( portal.url, username );
        }
        await grant( portal.database, "admin", [ { role: ROLE.ADMIN, spec: EVERY_SPEC } ] );
        await grant( portal.database, "editor", [ { role: ROLE.EDITOR, spec: EVERY_SPEC } ] );
        // A release the approver returned with comments, so that the release screen is drawn with its versions, its history and the editor's
        // actions (plan 9b, Task 8).
        const { release: returnedId, versions: returnedVersions } = await withPortalData( portal, ( db, store ) => returnedRelease( db, store, [ "CL021" ] ) );
        // A development version an approved change reached where it had changed the same entries, so that the Development screen is drawn
        // with its conflicts and the editor's two choices on each (plan 9b, Task 9).
        await withPortalData( portal, ( db, store ) => conflicted( db, store, "CL030", { items: 2 } ) );
        // A development version whose changelog is longer than the screen's page, so that it is drawn with its counts and "Show more", and
        // with the blocking anomaly that stands for an upload's check until it lands, which the studio says in the screen's language (plan
        // 9b's final review, I1 and I2).
        const long = await withPortalData( portal, async ( db, store ) => {
            const content = await productionContent( db, "CL010" );
            content.list.entries.slice( 0, 130 ).forEach( ( entry, index ) => {
                entry.description = { ...entry.description, bg: `Синтетично описание ${ index } за проверката` };
            } );
            await loadIntoDevelopment( db, store, "CL010", content, { actor: "local:editor", now: new Date() } );
            const id = ( await findVersion( db, "CL010", { stage: "development" } ) ).id;
            const unchecked = createAnomaly( "unchecked-content", null );
            await db.run( "INSERT INTO anomalies ( version_id, anomaly_no, item_no, type, level, message, sheet, row_number, column_number, details ) VALUES ( ?, 9302, NULL, ?, ?, ?, NULL, NULL, NULL, '{}' )",
                [ id, unchecked.type, unchecked.level, unchecked.message ] );
            return id;
        } );
        assert.equal( typeof long, "string" );
        const people = [ [ "admin", [ "/studio/", "/app/people", "/app/settings", "/app/environment-status" ] ],
            [ "editor", [ "/app/upload", "/app/development", "/app/releases", `/app/release?id=${ returnedId }` ] ], [ "nobody", [ "/studio/" ] ] ];
        const found = [];
        // A list's CSV the check accepts with warnings, so the result is drawn with an anomaly list: a word that mixes
        // Latin and Cyrillic letters, and an entry valid until a version before its own (both warnings in spec-model).
        const list = structuredClone( await seedContent( "CL008", SEED.nomenclatures ) );
        list.list.entries.push( { ...structuredClone( list.list.entries[ 0 ] ), key: "9999", description: { bg: "Тeст", en: "Test" }, since: "1.5.0", validUntil: "1.0.0" } );
        const checkedFile = Buffer.from( codeListCsv( list ) );
        // The same list with an entry twice, which cannot be read whole: refused with the anomalies that say what to mend.
        const twice = structuredClone( list );
        twice.list.entries.push( structuredClone( twice.list.entries[ 0 ] ) );
        const blockedFile = Buffer.from( codeListCsv( twice ) );
        // The seed's development version of the business rules gets a change with no English text, so that its changelog is drawn with an
        // entry, its form and a mark for the missing translation.
        const editorSession = await signIn( portal.url, "editor" );
        const asEditor = { accept: "application/json", cookie: editorSession.cookie };
        const developing = ( await ( await fetch( new URL( "/app/development", portal.url ), { headers: asEditor } ) ).json() ).data.versions.find( ( one ) => one.spec === "rules" );
        const added = await fetch( new URL( "/app/changelog-save", portal.url ), { method: "POST", headers: { ...asEditor, "content-type": "application/json", "x-xsrf-token": editorSession.token, origin: portal.url },
            body: JSON.stringify( { version: developing.version, corrections: [ { add: { category: "breaking", textBg: "Синтетична промяна за проверката", textEn: null } } ] } ) } );
        assert.equal( added.status, 200, await added.text() );
        const analyse = async ( staffPage, label ) => {
            // A screen is measured at rest. A refusal's toast fades in over 360 ms (the framework's toastIn), and measured while it did, its
            // text was blended into the page and read as below AA; shown, it is 7.26:1 and 5.78:1 on white (measured). So every animation that
            // ends is waited for first; one that repeats for ever would never be over, and is left running.
            // Two things this does not measure. Only the daylight theme, the one the shell starts in: the glass theme's contrast is a known
            // framework issue (CA-594), and the sweep never switches to it. And an element that fades out and is removed while this waits,
            // which axe never sees.
            await staffPage.locator( "body" ).evaluate( ( body ) => Promise.all( body.ownerDocument.getAnimations()
                .filter( ( animation ) => animation.effect !== null && animation.effect.getComputedTiming().iterations !== Infinity )
                .map( ( animation ) => animation.finished.catch( () => {} ) ) ) );
            const result = await new AxeBuilder( { page: staffPage } ).withTags( TAGS ).analyze();
            for ( const one of result.violations ) {
                found.push( `${ label } ${ one.id }: ${ one.nodes.map( ( node ) => node.target.join( " " ) ).join( " | " ) }` );
            }
        };
        for ( const [ username, addresses ] of people ) {
            for ( const language of [ "bg", "en" ] ) {
                // A browser of its own per person and language: the cookies are the person's.
                const browserContext = await browser.newContext();
                const staffPage = await browserContext.newPage();
                const session = await signIn( portal.url, username );
                await browserContext.addCookies( session.cookie.split( "; " ).map( ( pair ) => ( { name: pair.slice( 0, pair.indexOf( "=" ) ),
                    value: pair.slice( pair.indexOf( "=" ) + 1 ), url: portal.url } ) ) );
                await staffPage.goto( new URL( `/language/${ language }`, portal.url ).href );
                for ( const address of addresses ) {
                    const requested = new URL( address, portal.url ).href;
                    const response = await staffPage.goto( requested );
                    if ( response.status() !== 200 || response.url() !== requested ) {
                        found.push( `${ username } ${ language } ${ address } answered ${ response.status() } at ${ response.url() }` );
                        continue;
                    }
                    // The shell asks for its screen as it loads: axe must see the screen, not the page waiting for it.
                    await staffPage.waitForLoadState( "networkidle" );
                    await analyse( staffPage, `${ username } ${ language } ${ address }` );
                    // Upload once more after a check, with its result and an anomaly list drawn (plan 9b).
                    if ( address === "/app/upload" ) {
                        await staffPage.selectOption( "#ti-upload-spec", "CL008" );
                        await staffPage.setInputFiles( "#ti-upload-file", { name: "CL008.csv", mimeType: "text/csv", buffer: checkedFile } );
                        await staffPage.click( "#ti-upload-check" );
                        await staffPage.waitForSelector( "#ti-upload-result li" );
                        await staffPage.waitForLoadState( "networkidle" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (checked)` );
                        // And with a file refused, the anomalies that say what to mend in it listed as blocking, with their hint.
                        await staffPage.setInputFiles( "#ti-upload-file", { name: "CL008.csv", mimeType: "text/csv", buffer: blockedFile } );
                        await staffPage.click( "#ti-upload-check" );
                        // Waited for by Playwright's own text selector: a predicate given as a string is evaluated in the page, which its CSP
                        // refuses (measured), and the browser's globals are not this file's.
                        await staffPage.waitForSelector( `#ti-upload-result-title:text-is(${ JSON.stringify( labels.upload[ "blocked-title" ][ language ] ) })` );
                        await staffPage.waitForSelector( "#ti-upload-result li" );
                        await staffPage.waitForLoadState( "networkidle" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (a file refused)` );
                    }
                    // Development once more with a version's changelog open: its anomalies, its form and its marks (plan 9b).
                    if ( address === "/app/development" ) {
                        // The rules' version by name: the conflicted list's comes first in the list now.
                        await staffPage.click( "#ti-development-list button[data-spec=\"rules\"]" );
                        await staffPage.waitForSelector( "#ti-development-entries textarea" );
                        await staffPage.waitForLoadState( "networkidle" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (a changelog open)` );
                        // With a change queued to add, not saved yet: its line and its Remove. Nothing is sent until Save.
                        await staffPage.selectOption( "#ti-development-add-category", "breaking" );
                        await staffPage.fill( "#ti-development-add-bg", "Синтетична промяна, добавена за проверката" );
                        await staffPage.fill( "#ti-development-add-en", "A synthetic change added for the check" );
                        await staffPage.click( "#ti-development-add-button" );
                        await staffPage.waitForSelector( "#ti-development-queued li" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (a change queued)` );
                        // And a long changelog's first page, with its counts, "Show more" and the studio's own blocking anomaly (plan 9b's final
                        // review, I1 and I2).
                        await staffPage.goto( requested );
                        await staffPage.waitForSelector( "#ti-development-list button[data-spec=\"CL010\"]" );
                        await staffPage.click( "#ti-development-list button[data-spec=\"CL010\"]" );
                        await staffPage.waitForSelector( "#ti-development-more" );
                        await staffPage.waitForLoadState( "networkidle" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (a long changelog, a page drawn)` );
                        // And the conflicted list's, with its conflicts drawn (plan 9b, Task 9).
                        await staffPage.goto( requested );
                        await staffPage.waitForSelector( "#ti-development-list button[data-spec=\"CL030\"]" );
                        await staffPage.click( "#ti-development-list button[data-spec=\"CL030\"]" );
                        await staffPage.waitForSelector( "#ti-development-conflicts li" );
                        await staffPage.waitForLoadState( "networkidle" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (conflicts open)` );
                        // And once more with a submission refused, its reasons listed: the rules' version gains a blocking anomaly after the
                        // screen offered it, and is refused for it (plan 9b, Task 8).
                        await staffPage.goto( requested );
                        await staffPage.waitForSelector( "#ti-development-submit-form input[type=\"checkbox\"][data-spec=\"rules\"]" );
                        await staffPage.check( "#ti-development-submit-form input[type=\"checkbox\"][data-spec=\"rules\"]" );
                        await staffPage.fill( "#ti-development-summary-bg", "Синтетично издание за проверката" );
                        await staffPage.fill( "#ti-development-summary-en", "A synthetic release for the check" );
                        await withPortalData( portal, ( db ) => db.run( SYNTHETIC_BLOCKING, [ developing.version ] ) );
                        try {
                            await staffPage.click( "#ti-development-submit-button" );
                            await staffPage.waitForSelector( "#ti-development-submit-reasons li" );
                            await staffPage.waitForLoadState( "networkidle" );
                            await analyse( staffPage, `${ username } ${ language } ${ address } (a submission refused)` );
                            // And the version itself, its blocking anomaly listed above its warnings.
                            await staffPage.click( "#ti-development-list button[data-spec=\"rules\"]" );
                            await staffPage.waitForSelector( "#ti-development-version li:has-text(\"A synthetic blocking anomaly\")" );
                            await staffPage.waitForLoadState( "networkidle" );
                            await analyse( staffPage, `${ username } ${ language } ${ address } (a blocking anomaly listed)` );
                        } finally {
                            await withPortalData( portal, ( db ) => db.run( "DELETE FROM anomalies WHERE version_id = ? AND anomaly_no = 9301", [ developing.version ] ) );
                        }
                    }
                    // The release screen once more with the question a withdrawal asks first, which writes nothing until it is answered.
                    if ( address.startsWith( "/app/release?" ) ) {
                        await staffPage.click( "#ti-release-versions button" );
                        await staffPage.waitForSelector( "#ti-release-confirm" );
                        await analyse( staffPage, `${ username } ${ language } ${ address } (asked before withdrawing)` );
                        await staffPage.click( "#ti-release-confirm-no" );
                        // And with a resubmission refused: the version gains a blocking anomaly after the screen offered Resubmit, so the
                        // refusal lists its reasons, and the release, read again, says it cannot go back yet and why.
                        await withPortalData( portal, ( db ) => db.run( SYNTHETIC_BLOCKING, [ returnedVersions.CL021 ] ) );
                        try {
                            await staffPage.click( "#ti-release-resubmit" );
                            await staffPage.waitForSelector( "#ti-release-refused-reasons li" );
                            await staffPage.waitForSelector( "#ti-release-reasons li" );
                            await staffPage.waitForLoadState( "networkidle" );
                            await analyse( staffPage, `${ username } ${ language } ${ address } (a resubmission refused)` );
                        } finally {
                            await withPortalData( portal, ( db ) => db.run( "DELETE FROM anomalies WHERE version_id = ? AND anomaly_no = 9301", [ returnedVersions.CL021 ] ) );
                        }
                    }
                }
                await browserContext.close();
            }
        }
        assert.deepEqual( found, [] );
    } );

    // The studio's stylesheet darkens the daylight theme's tokens (CA-594). Loaded last, a rule for `:root` would also beat
    // the glass theme, which has no `:root` selector, and give it dark text on its dark background (measured, 25141e6).
    it( "applies the studio's colour tokens to the daylight theme only", { timeout: 60000 }, async ( context ) => {
        if ( skip !== null ) {
            context.skip( skip );
            return;
        }
        const TOKENS = [ "--fg-tertiary", "--accent", "--accent-hover", "--accent-ring" ];
        const tidy = ( value ) => value.replace( /\s+/g, " " ).trim().toLowerCase();
        // The expected values are read from the stylesheets as served, so that they cannot drift from what the page loads.
        const tokensIn = ( css, selector ) => {
            const block = css.slice( css.indexOf( selector ) ).match( /{([^}]*)}/ )[ 1 ];
            return Object.fromEntries( TOKENS.map( ( name ) => [ name, tidy( block.match( new RegExp( `${ name }:([^;]+);` ) )[ 1 ] ) ] ) );
        };
        const glass = tokensIn( ( await get( "/static/scripts/ti-theme-black-glass.css" ) ).text, '[data-theme="glass"]' );
        const daylight = tokensIn( ( await get( "/static/scripts/studio.css" ) ).text, '[data-theme="daylight"]' );
        await page.goto( new URL( "/studio/", portal.url ).href );
        // A script as a string: it runs in the browser, whose globals this file does not declare.
        const inEffect = ( theme ) => page.evaluate( `( () => {
            document.documentElement.setAttribute( "data-theme", ${ JSON.stringify( theme ) } );
            const style = getComputedStyle( document.documentElement );
            return Object.fromEntries( ${ JSON.stringify( TOKENS ) }.map( ( name ) => [ name, style.getPropertyValue( name ).replace( /\\s+/g, " " ).trim().toLowerCase() ] ) );
        } )()` );
        assert.deepEqual( await inEffect( "daylight" ), daylight );
        assert.deepEqual( await inEffect( "glass" ), glass );
    } );
} );
