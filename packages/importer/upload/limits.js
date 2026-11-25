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
 * What reading an upload may cost, and the refusal it meets when it would cost more (design record §10.1: uploads are
 * hostile input, even from staff). The limits are measured, not guessed (plan 9b, Task 3); the arithmetic is beside
 * DEFAULT_LIMITS.
 */

/**
 * Why an upload is refused. The portal shows each as a label (`studio.refused.upload.<reason>`), so a new reason needs
 * one in both languages.
 *
 * @readonly
 * @enum {string}
 * @public
 */
const REFUSAL = Object.freeze( {
    /** Larger than `maxBytes`, found before anything is parsed. */
    SIZE: "size",
    /** An archive whose parts inflate past `maxInflatedBytes`, counted as they inflate. */
    INFLATED: "inflated",
    /** A read still running at `timeoutMs`. */
    TIME: "time",
    /** A read whose heap passed `maxMemoryMb`. */
    MEMORY: "memory",
    /**
     * Not a workbook or a CSV of the kind, a broken archive or CSV, XML that declares a DOCTYPE, text that holds U+0000, or an
     * item's key longer than `MAX_KEY_BYTES`.
     */
    FORMAT: "format",
    /** A CSV that is not UTF-8. */
    ENCODING: "encoding",
    /** A file of another spec: a list's sheet that names another list, or a code-list file for a module or the rules. */
    SPEC: "spec",
    /** A code list's workbook with more than one sheet. */
    SHEETS: "sheets"
} );
module.exports.REFUSAL = REFUSAL;

const REASONS = new Set( Object.values( REFUSAL ) );

const TEXT = Object.freeze( {
    [ REFUSAL.SIZE ]: "the file is larger than the limit",
    [ REFUSAL.INFLATED ]: "the archive inflates past the limit",
    [ REFUSAL.TIME ]: "reading it took longer than the limit",
    [ REFUSAL.MEMORY ]: "reading it needed more memory than the limit",
    [ REFUSAL.FORMAT ]: "it is not a workbook or CSV of this kind, or it is broken, or its text cannot be stored",
    [ REFUSAL.ENCODING ]: "the CSV is not UTF-8",
    [ REFUSAL.SPEC ]: "the file belongs to another spec",
    [ REFUSAL.SHEETS ]: "a code list's workbook holds more than one sheet"
} );

/**
 * An upload refused before anything is written, for one of `REFUSAL`'s reasons. It reaches the caller of `readUpload`
 * as itself, whichever side of the worker found it.
 *
 * @public
 */
class UploadRefusedError extends Error {

    /**
     * @param {string} reason One of `REFUSAL`.
     * @param {{cause?: *}} [options]
     * @throws {TypeError} For a reason that is not one of `REFUSAL`: without a label it would reach the screen as a bare
     *     key.
     */
    constructor( reason, options ) {
        if ( !REASONS.has( reason ) ) {
            throw new TypeError( `"${ reason }" is not a reason an upload is refused for.` );
        }
        super( `The upload is refused: ${ TEXT[ reason ] }.`, options );
        this.name = "UploadRefusedError";
        this.reason = reason;
    }
}
module.exports.UploadRefusedError = UploadRefusedError;

/**
 * @typedef {Object} UploadLimits
 * @property {number} maxBytes The file's size, in bytes.
 * @property {number} maxInflatedBytes An archive's parts once inflated, in bytes, all parts together.
 * @property {number} timeoutMs The whole read, from starting the worker to its answer.
 * @property {number} maxMemoryMb The worker's old generation, where a parse's objects live. Buffers live outside it, and
 *     are bounded by the two byte limits instead.
 */

/**
 * The limits an upload is read under, set to clear the largest real file with room to spare and no more. Measured on
 * 2026-11-20 through `readUpload`, in its worker (plan 9b, Task 3), on the largest real files: CL011, the largest code
 * list (39,005 entries), as its CSV download (24,182,356 B) and as a one-sheet workbook cut from nomenclatures 1.5.33
 * with its styles (2,670,360 B, 31,231,906 B inflated); e-Hospitalization 1.1.1, the largest module (563,171 B); and
 * the rules 1.1.1 (29,693 B). Five reads of each for the time, the heap polled for its peak.
 *
 * - `maxBytes`: the largest file, CL011's CSV, 24,182,356 B × 1.5 = 36,273,534 B, rounded up to a whole MiB: 35 MiB.
 * - `maxInflatedBytes`: the largest inflated, CL011's workbook, 31,231,906 B × 3 = 93,695,718 B.
 * - `timeoutMs`: the slowest read, CL011's workbook at 4,033 ms, × 10 = 40,330 ms, above the 10 s floor.
 * - `maxMemoryMb`: the worker's peak used heap, 181 MB on CL011's workbook, × 2 = 362 MB. The smallest limit that still
 *   read it was 93 MB, and e-Hospitalization's 99 MB.
 *
 * @type {Readonly<UploadLimits>}
 * @public
 */
module.exports.DEFAULT_LIMITS = Object.freeze( {
    maxBytes: 35 * 1024 * 1024,
    maxInflatedBytes: 93695718,
    timeoutMs: 40330,
    maxMemoryMb: 362
} );

/**
 * The longest an item's key may be, in UTF-8 bytes, as the model writes it (`itemKeys`: `entry:<key>#1`, `column:<title>`,
 * `element:<code>:<identity>#n`, or `element:<parent key>@<position>` for an element without an identity, `rule:<id>`): a file with a longer one is refused as `format`. PostgreSQL refuses an index row
 * over 2,704 bytes (SQLSTATE 54000), and the key is in two indexes, `items_identity` and `changelog_difference`, the second with
 * its aspect after it. Measured on 2026-11-22 through `loadUpload`, in a scratch schema, with incompressible text: an entry key
 * of 2,638 ASCII bytes loaded and one of 2,639 failed `changelog_difference` ("index row size 2712 exceeds btree version 4
 * maximum 2704"), the same at three fresh tries each; a column's title failed at 2,640. Text that compresses goes further, so
 * the bound is on bytes, well under the smallest failure, and far over the longest key of the published workbooks: 112 bytes,
 * an element of e-Examination 1.3.10 (measured on the same day, every list of nomenclatures 1.5.33 at most 47).
 *
 * @type {number}
 * @public
 */
module.exports.MAX_KEY_BYTES = 1024;
