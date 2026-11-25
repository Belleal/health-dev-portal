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
 * The studio's labels (plan 9a): every one in both languages, none empty, and every key a fragment names present.
 */

const { describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const fs = require( "node:fs" );
const path = require( "node:path" );
const catalogue = require( "../../studio/labels.json" );

// A leaf is an object with a language; anything else is a branch.
const leavesOf = ( node, prefix = "" ) => Object.entries( node ).flatMap( ( [ key, value ] ) => {
    const here = prefix === "" ? key : `${ prefix }.${ key }`;
    return ( typeof value === "object" && value !== null && ( "en" in value || "bg" in value ) ) ? [ [ here, value ] ] : leavesOf( value, here );
} );

describe( "The studio's labels", () => {

    it( "every studio label has Bulgarian and English", () => {
        const leaves = leavesOf( catalogue );
        assert.ok( leaves.length > 0 );
        for ( const [ key, value ] of leaves ) {
            assert.deepEqual( Object.keys( value ).sort(), [ "bg", "en" ], key );
            for ( const language of [ "bg", "en" ] ) {
                assert.equal( typeof value[ language ], "string", `${ key } (${ language })` );
                assert.notEqual( value[ language ].trim(), "", `${ key } (${ language })` );
            }
        }
    } );

    // Two Bulgarian labels were wrong on screen: one glossed "издание" with the English "(release)", and one wrote "във" before a word that
    // does not start with в or ф, where Bulgarian writes "в" (plan 9b's final review, deferred minors).
    it( "no Bulgarian label glosses a word in English, or writes \"във\" where Bulgarian writes \"в\"", () => {
        const found = [];
        for ( const [ key, value ] of leavesOf( catalogue ) ) {
            if ( /\brelease\b/i.test( value.bg ) ) {
                found.push( `${ key }: ${ value.bg }` );
            }
            for ( const [ , next ] of value.bg.matchAll( /(?:^|[\s(„])[Вв]ъв\s+(\S)/gu ) ) {
                if ( !/[ВвФф]/u.test( next ) ) {
                    found.push( `${ key }: ${ value.bg }` );
                }
            }
        }
        assert.deepEqual( found, [] );
    } );

    it( "every key a studio fragment names is in the catalogue", () => {
        const keys = new Set( leavesOf( catalogue ).map( ( [ key ] ) => key ) );
        const directory = path.join( __dirname, "..", "..", "public", "fragments" );
        const files = fs.readdirSync( directory, { recursive: true } ).filter( ( name ) => name.endsWith( ".html" ) );
        for ( const file of files ) {
            const html = fs.readFileSync( path.join( directory, file ), "utf8" );
            for ( const [ , key ] of html.matchAll( /x-text-label(?::[\w-]+)?="(studio\.[\w.-]+)"/g ) ) {
                assert.ok( keys.has( key ), `${ file } names ${ key }` );
            }
        }
    } );

    it( "no visible or announced text in a fragment is a literal English one", () => {
        // A literal in an attribute or an expression reaches a Bulgarian screen as English (the sidebar's theme button and its
        // names did, until labelled). A literal needs its label: `x-text-label:<attribute>` beside it, or no literal at all.
        const directory = path.join( __dirname, "..", "..", "public", "fragments" );
        const files = fs.readdirSync( directory, { recursive: true } ).filter( ( name ) => name.endsWith( ".html" ) );
        const found = [];
        for ( const file of files ) {
            const html = fs.readFileSync( path.join( directory, file ), "utf8" ).replace( /<!--[\s\S]*?-->/g, "" );
            for ( const [ tag ] of html.matchAll( /<[a-z][^>]*>/g ) ) {
                for ( const [ , attribute ] of tag.matchAll( /(?<![:\w-])(aria-label|data-tip|title|placeholder)="[^"]+"/g ) ) {
                    if ( !tag.includes( `x-text-label:${ attribute }=` ) && !tag.includes( `x-bind:${ attribute }=` ) ) {
                        found.push( `${ file }: ${ attribute } in ${ tag.slice( 0, 60 ) }` );
                    }
                }
                // An expression that picks between English words: the words belong in the catalogue.
                for ( const [ expression ] of tag.matchAll( /x-(?:text|bind:[\w-]+)="[^"]*'[A-Z][a-z]+[^']*'[^"]*"/g ) ) {
                    found.push( `${ file }: ${ expression }` );
                }
            }
        }
        assert.deepEqual( found, [] );
    } );

    it( "every refusal reason the studio raises is a label with Bulgarian and English", () => {
        // A refusal's `details` is looked up as a label by the framework; a key missing here would reach a Bulgarian screen as the raw key.
        const keys = new Set( leavesOf( catalogue ).map( ( [ key ] ) => key ) );
        const directory = path.join( __dirname, "..", "..", "studio" );
        const raised = fs.readdirSync( directory ).filter( ( name ) => name.endsWith( ".js" ) )
            .flatMap( ( name ) => [ ...fs.readFileSync( path.join( directory, name ), "utf8" ).matchAll( /"(studio\.refused\.[\w.-]+)"/g ) ].map( ( match ) => match[ 1 ] ) );
        assert.ok( raised.length >= 10, "the sweep found the refusals" );
        for ( const key of new Set( raised ) ) {
            assert.ok( keys.has( key ), key );
        }
    } );

    it( "every screen the studio registers has a title in the topbar, in both languages", () => {
        // The framework's topbar and the tab's title read `interface.topbar.<screen>`; without it the topbar is blank and the
        // tab keeps the last screen's title (WCAG 2.4.2).
        const directory = path.join( __dirname, "..", "..", "studio" );
        const screens = fs.readdirSync( directory ).filter( ( name ) => name.endsWith( ".js" ) )
            .flatMap( ( name ) => [ ...fs.readFileSync( path.join( directory, name ), "utf8" ).matchAll( /addFragment\(\s*"([\w-]+)"/g ) ].map( ( match ) => match[ 1 ] ) );
        assert.ok( screens.includes( "people" ), "the sweep found People" );
        for ( const screen of screens ) {
            const title = catalogue.interface.topbar[ screen ];
            assert.ok( title, `interface.topbar.${ screen }` );
            for ( const language of [ "bg", "en" ] ) {
                assert.ok( typeof title[ language ] === "string" && title[ language ].trim() !== "", `${ screen } (${ language })` );
            }
        }
    } );

    // Upload takes a code list's CSV as well as a workbook: named "Upload a workbook", the entry told an editor holding a CSV it was not for
    // them (CodeRabbit on PR 11). The screen itself says which files it reads.
    it( "the Upload entry and its title name no one kind of file, and the sidebar's own text is the label's", () => {
        for ( const label of [ catalogue.interface.topbar.upload, catalogue.studio.nav.upload ] ) {
            assert.doesNotMatch( label.en, /workbook|CSV/i );
            assert.doesNotMatch( label.bg, /работна книга|CSV/i );
        }
        const sidebar = fs.readFileSync( path.join( __dirname, "..", "..", "public", "fragments", "components", "component-sidebar.html" ), "utf8" );
        assert.equal( sidebar.includes( "Upload a workbook" ), false, "no fallback text says otherwise before the labels load" );
        assert.ok( sidebar.includes( catalogue.studio.nav.upload.en ), "the fallback text is the English label" );
    } );
} );
