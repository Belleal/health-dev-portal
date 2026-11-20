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
 * The limits an upload is read under (plan 9b, Task 6): the importer's measured defaults and how many uploads run at
 * once, each one the configuration names replaced, and a configuration that names a limit wrongly refused as the portal
 * is made, not at the first upload.
 */

const { describe, it } = require( "node:test" );
const assert = require( "node:assert/strict" );
const { DEFAULT_LIMITS } = require( "@health-dev-portal/importer/upload" );
const { uploadLimits } = require( "#studio/upload" );

describe( "The upload limits", () => {

    it( "are the importer's defaults and two uploads at once, each one the configuration names replaced", () => {
        assert.deepEqual( uploadLimits(), { ...DEFAULT_LIMITS, concurrent: 2 } );
        assert.deepEqual( uploadLimits( null ), { ...DEFAULT_LIMITS, concurrent: 2 } );
        assert.deepEqual( uploadLimits( { maxBytes: 1024, concurrent: 1 } ), { ...DEFAULT_LIMITS, maxBytes: 1024, concurrent: 1 } );
        assert.ok( Object.isFrozen( uploadLimits( {} ) ) );
    } );

    it( "refuse a name that is no limit, a value that is no positive number, and a time setTimeout cannot keep", () => {
        for ( const configured of [ { maxByte: 1024 }, { maxBytes: 0 }, { maxBytes: -1 }, { maxBytes: "1024" }, { timeoutMs: Infinity }, { maxMemoryMb: NaN },
            { timeoutMs: 2147483648 }, { concurrent: 0 }, { concurrent: 1.5 }, { concurrent: "2" } ] ) {
            assert.throws( () => uploadLimits( configured ), TypeError, JSON.stringify( configured ) );
        }
        assert.equal( uploadLimits( { timeoutMs: 2147483647 } ).timeoutMs, 2147483647 );
    } );
} );
