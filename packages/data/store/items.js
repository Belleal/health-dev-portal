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

const crypto = require( "node:crypto" );
const { SPEC_KIND } = require( "@health-dev-portal/spec-model/kinds" );

// The fields each kind of content has. A field outside these would be lost on the way back, so it is refused instead;
// change notes are known and left out, since the changelog keeps them (design record §4.7).
const FIELDS = Object.freeze( {
    [ SPEC_KIND.MODULE ]: [ "kind", "spec", "version", "messages", "conditions", "conditionBindings", "blueprintBindings", "dictionary", "changeNotes" ],
    [ SPEC_KIND.CODE_LIST ]: [ "kind", "spec", "version", "list", "changeNotes" ],
    [ SPEC_KIND.RULES ]: [ "kind", "spec", "version", "rules", "changeNotes" ]
} );

const sha256 = ( text ) => crypto.createHash( "sha256" ).update( text ).digest( "hex" );

// A shallow copy without the given fields: the content comes frozen from the importer and is never changed here.
const without = ( object, ...fields ) => Object.fromEntries( Object.entries( object ).filter( ( [ field ] ) => !fields.includes( field ) ) );

// Every item of a content in the order `encodeContent` numbers them, each given to `add` with its kind, identity, parent's
// number, place among its siblings and own fields; `add` returns the item's number.
const eachItem = ( kind, content, add ) => {
    const fields = FIELDS[ kind ];
    if ( !fields ) {
        throw new TypeError( `A ${ kind } version has no content to store.` );
    }
    const unknown = Object.keys( content ).filter( ( field ) => !fields.includes( field ) );
    if ( unknown.length ) {
        throw new TypeError( `A ${ kind } version cannot store ${ unknown.join( ", " ) }: it would not come back.` );
    }
    if ( kind === SPEC_KIND.MODULE ) {
        const element = ( node, parent, position ) => {
            const number = add( "element", node.identity, parent, position, without( node, "children" ) );
            node.children.forEach( ( child, index ) => element( child, number, index ) );
        };
        content.messages.forEach( ( message, index ) => {
            const number = add( "message", message.code, null, index, without( message, "elements" ) );
            message.elements.forEach( ( node, position ) => element( node, number, position ) );
        } );
        content.conditions.forEach( ( condition, index ) => add( "condition", condition.id, null, index, condition ) );
        content.dictionary.forEach( ( entry, index ) => add( "dictionary", entry.abbreviation, null, index, entry ) );
        content.conditionBindings.forEach( ( binding, index ) => add( "condition-binding", `${ binding.message } ${ binding.element } ${ binding.condition }`, null, index, binding ) );
        content.blueprintBindings.forEach( ( binding, index ) => add( "blueprint-binding", `${ binding.message } ${ binding.element }`, null, index, binding ) );
    } else if ( kind === SPEC_KIND.CODE_LIST ) {
        const list = add( "list", content.list.id, null, 0, without( content.list, "columns", "entries" ) );
        content.list.columns.forEach( ( column, index ) => add( "column", column.title, list, index, column ) );
        content.list.entries.forEach( ( entry, index ) => add( "entry", entry.key, list, index, entry ) );
    } else {
        content.rules.forEach( ( rule, index ) => add( "rule", rule.id, null, index, rule ) );
    }
};

// What a content's hash is over: its items as one JSON array of [kind, identity, parent, position, data]. Fed to the hash
// item by item, a megabyte at a time, the array's text is never made whole, which for CL011 ran to 50 MB (plan 9b, Task
// 4b); the bytes are the array's, so the hash is the one stored versions already carry.
const HASHED_AT = 1 << 20;
const contentHasher = () => {
    const hash = crypto.createHash( "sha256" );
    let pending = "[";
    let first = true;
    return {
        add: ( item ) => {
            pending += `${ first ? "" : "," }${ JSON.stringify( [ item.kind, item.identity, item.parent_no, item.position_no, item.data ] ) }`;
            first = false;
            if ( pending.length >= HASHED_AT ) {
                hash.update( pending );
                pending = "";
            }
        },
        digest: () => hash.update( `${ pending }]` ).digest( "hex" )
    };
};

/**
 * Turns a version's content into items: one per message, element, condition, dictionary entry, binding, code-list
 * column, entry or rule (design record §3.2). Each keeps its identity, its parent and its position among its siblings,
 * and its own fields as JSON without its children. The content's hash is over the items, so the same content always
 * hashes alike.
 *
 * @method
 * @param {string} kind One of `SPEC_KIND`: module, code-list or rules.
 * @param {import( "#definitions" ).VersionContent} content Change notes, if present, are left out.
 * @returns {{items: import( "#definitions" ).ItemRow[], hash: string}}
 * @throws {TypeError} For a kind without content, or a field the items could not give back.
 * @public
 */
module.exports.encodeContent = ( kind, content ) => {
    const items = [];
    const hash = contentHasher();
    eachItem( kind, content, ( itemKind, identity, parent, position, data ) => {
        const json = JSON.stringify( data );
        const item = { item_no: items.length + 1, kind: itemKind, identity: identity === undefined ? null : identity, parent_no: parent, position_no: position, data: json,
            hash: sha256( json ) };
        items.push( item );
        hash.add( item );
        return items.length;
    } );
    return { items: items, hash: hash.digest() };
};

/**
 * A content's hash, as `encodeContent` gives it, without making its items: a write that records only the hash makes no row
 * and no hash per item, 39,005 of each for CL011 (plan 9b, Task 4b).
 *
 * @method
 * @param {string} kind One of `SPEC_KIND`: module, code-list or rules.
 * @param {import( "#definitions" ).VersionContent} content
 * @param {Map<Object, string>} [written] Items' fields already written out from these very objects, unchanged since, as
 *     `diffKeyed` leaves them: taken as they are, CL011's 39,005 entries are not written out a second time.
 * @returns {string}
 * @throws {TypeError} As `encodeContent` does.
 * @private
 */
module.exports.contentHash = ( kind, content, written ) => {
    const hash = contentHasher();
    let count = 0;
    eachItem( kind, content, ( itemKind, identity, parent, position, data ) => {
        count += 1;
        hash.add( { kind: itemKind, identity: identity === undefined ? null : identity, parent_no: parent, position_no: position,
            data: written && written.has( data ) ? written.get( data ) : JSON.stringify( data ) } );
        return count;
    } );
    return hash.digest();
};

const TOP = Object.freeze( { message: "messages", condition: "conditions", dictionary: "dictionary", "condition-binding": "conditionBindings",
    "blueprint-binding": "blueprintBindings", rule: "rules" } );
const CHILDREN = Object.freeze( { element: [ "elements", "children" ], column: [ "columns" ], entry: [ "entries" ] } );

// The empty children an object of each kind is given before they are placed, made fresh for each: copied from a template
// with structuredClone, they cost 50 ms per decoding of CL011, whose 39,005 entries have none, and 0.3 s of an upload of it
// (plan 9b, Task 4b).
const SHELL = Object.freeze( { message: () => ( { elements: [] } ), element: () => ( { children: [] } ), list: () => ( { columns: [], entries: [] } ) } );

// The object an item's data makes. Parsed JSON is already a fresh object of its own, so one with no children to receive
// is used as it is rather than copied again.
const objectOf = ( item ) => {
    const parsed = JSON.parse( item.data );
    if ( Object.hasOwn( SHELL, item.kind ) ) {
        return { ...parsed, ...SHELL[ item.kind ]() };
    }
    return parsed !== null && typeof parsed === "object" && !Array.isArray( parsed ) ? parsed : { ...parsed };
};

/**
 * Builds a version's content back from its rows, and says which row each object came from. Every object is made first
 * and placed second, so a parent need not come before its children: an item moved under one inserted after it has the
 * lower number (plan 6a). Siblings are ordered by position, then by item number.
 *
 * @method
 * @param {string} kind One of `SPEC_KIND`: module, code-list or rules.
 * @param {string} spec
 * @param {string|null} number The stored version's number, which the content's `version` takes.
 * @param {import( "#definitions" ).ItemRow[]} items
 * @returns {{content: import( "#definitions" ).VersionContent, rowOf: Map<Object, import( "#definitions" ).ItemRow>}}
 * @throws {TypeError} For an item of a kind no content has.
 * @public
 */
module.exports.decodeRows = ( kind, spec, number, items ) => {
    const objects = new Map();
    const rowOf = new Map();
    for ( const item of items ) {
        if ( !( item.kind in TOP ) && !( item.kind in CHILDREN ) && item.kind !== "list" ) {
            throw new TypeError( `Unknown item kind "${ item.kind }" in ${ spec } ${ number }.` );
        }
        const object = objectOf( item );
        objects.set( item.item_no, object );
        rowOf.set( object, item );
    }
    const top = { messages: [], conditions: [], dictionary: [], conditionBindings: [], blueprintBindings: [], rules: [] };
    let list = null;
    const arrays = new Set();
    for ( const item of items ) {
        const object = objects.get( item.item_no );
        let array;
        if ( item.kind === "list" ) {
            list = object;
            continue;
        } else if ( item.kind in TOP ) {
            array = top[ TOP[ item.kind ] ];
        } else {
            const parent = objects.get( item.parent_no );
            array = parent[ CHILDREN[ item.kind ].find( ( field ) => Array.isArray( parent[ field ] ) ) ];
        }
        array.push( object );
        arrays.add( array );
    }
    const order = ( a, b ) => {
        const first = rowOf.get( a );
        const second = rowOf.get( b );
        return first.position_no - second.position_no || first.item_no - second.item_no;
    };
    for ( const array of arrays ) {
        // Rows come by item number, so siblings are almost always in order already: one look along them instead of a sort,
        // which a run already in order would leave as it is.
        let ordered = true;
        for ( let index = 1; ordered && index < array.length; index += 1 ) {
            ordered = order( array[ index - 1 ], array[ index ] ) <= 0;
        }
        if ( !ordered ) {
            array.sort( order );
        }
    }
    let content;
    if ( kind === SPEC_KIND.MODULE ) {
        content = { kind: kind, spec: spec, version: number, messages: top.messages, conditions: top.conditions, conditionBindings: top.conditionBindings,
            blueprintBindings: top.blueprintBindings, dictionary: top.dictionary };
    } else if ( kind === SPEC_KIND.CODE_LIST ) {
        content = { kind: kind, spec: spec, version: number, list: list };
    } else {
        content = { kind: kind, spec: spec, version: number, rules: top.rules };
    }
    return { content: content, rowOf: rowOf };
};

/**
 * Builds a version's content back from its items, whatever order they arrive in: siblings are ordered by position,
 * then by item number.
 *
 * @method
 * @param {string} kind One of `SPEC_KIND`: module, code-list or rules.
 * @param {string} spec
 * @param {string|null} number The stored version's number, which the content's `version` takes.
 * @param {import( "#definitions" ).ItemRow[]} items
 * @returns {import( "#definitions" ).VersionContent}
 * @public
 */
module.exports.decodeContent = ( kind, spec, number, items ) => module.exports.decodeRows( kind, spec, number, items ).content;
