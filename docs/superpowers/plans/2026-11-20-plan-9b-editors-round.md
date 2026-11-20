# Plan 9b: The editor's round. Upload, the changelog, submit, withdraw, resubmit and conflicts

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An editor works a change through the studio:
- uploads a workbook, or a single code list, into a spec's development version: checked first, then written on confirmation;
- corrects its changelog;
- submits one or more versions as a release;
- sees what was returned, with the comments, and resubmits or withdraws;
- resolves the conflicts that approved changes cause.

Settings remember who changed them (HEL-50).

**Architecture:**
- **Reading an upload.** A file reaches the server through a route the portal registers itself, `POST /app/upload/:spec`, as raw bytes under a hard byte cap. It sits behind the framework's sign-in, CSRF check and per-request role refresh. The importer reads the file in a worker thread with size, inflated-size, time and memory limits. The data layer then checks it against the development version, or loads it into that version.
- **Screens.** Development, Upload and Releases are framework fragments, like 9a's. Their views and services check the editor role and the editor's spec limit on the server.
- **What 9b adds to the data layer.** Revisions and an actor on changelog corrections, an actor on every conflict resolution, a history of settings changes, and the readers the screens need.

**Tech Stack:**
- Node 26, CommonJS, `node --test`;
- `node:worker_threads` (built in);
- `@ti-engine/web-framework` 1.63.1;
- the importer (exceljs, already a dependency);
- the data layer on SQLite and PostgreSQL.

**Spec:** [`docs/superpowers/specs/2026-11-18-staff-area-design.md`](../specs/2026-11-18-staff-area-design.md): §2, §3, §5.2,
§5.3, §6.1–§6.3, §6.5, §7, §9, §10. The design record [`2026-10-14-portal-foundation-design.md`](../specs/2026-10-14-portal-foundation-design.md):
§5.3, §5.4, §5.6, §7.3–§7.5, §7.8, §7.11, §10.1. Plan 9a: [`2026-11-19-plan-9a-staff-foundation.md`](2026-11-19-plan-9a-staff-foundation.md).

**Starts from** `main` at `5b89941` (plan 9a, PR #10), on branch `feat/plan-9b-editors-round`. Card: HEL-48. HEL-50 is
folded in (Boris, 2026-11-20). **9c, the approver's round,** follows: the queue, the approver's side of the release
screen, review and promotion.

## Decisions this plan takes

**Boris, 2026-11-20:**
- **Transport.** The upload reaches the server on a route the portal registers, `POST /app/upload/:spec`, which takes
  the file's raw bytes, not JSON. The framework parses every service request as JSON under a fixed 1 MiB limit
  (`web-server.js:648-652`, measured) and has no file upload. A framework upload facility goes on a CA card (Task 10).
- **Check, then confirm** (design record §5.6). The first request reads and checks the file and writes nothing: the
  screen shows its anomalies and how many items it adds, changes and removes. "Load into development" sends the same
  file again with `?step=load`, and only that request writes. The browser keeps the file between the two requests, so
  the server holds no state.
- **A code list's CSV is the portal's own download layout** (`codeListCsv`, `spec-model/model/downloads.js:79`): UTF-8
  with a BOM, CRLF line endings, and the header `key, description_bg, description_en, display_bg, display_en, <the list's
  columns>, since, valid_until`. A list downloaded from the public site and uploaded unchanged changes nothing. A
  one-sheet workbook is read in the template's layout (`readCodeListSheet`).

**This plan's calls** (the spec leaves them open; each one goes into the record in Task 10):
- **The limits' values are measured in Task 3, not guessed.** The spec's suggested starting value, 20 MB, is already
  below CL011 as CSV (24.2 MB). A one-list workbook inflates 14× (CL011: 1.67 MB on disk, 23.7 MB inflated), measured
  for this plan.
- **A file that cannot be read writes nothing.** Some blocking anomalies are found while reading: a missing sheet, a
  missing header or column, a structure that cannot be built, or a repeated key, whose row the reader drops. For these,
  the upload is refused and the anomalies are shown (record §5.3). Blocking anomalies that the content check finds are
  saved, and they stop submission (record §5.4, staff §6.2).
- **An upload names an existing spec of the right kind.**
  - An unknown spec is refused; the loader no longer creates one. `nomenclatures` is refused too: the whole workbook is
    a migration input only.
  - A code list's sheet must carry the chosen spec's ID.
  - A module workbook is loaded only into a module spec.
  - The list-level fields a single-list file cannot carry (status, dynamic, visibility, remark, English name) are kept
    from the development version.
- **The workbook's Change Notes sheet is not read on upload.** That is the loader's behaviour today. The changelog is
  the portal's, and the Upload screen says so.
- **The editor's spec limit, by action.**
  - Actions on a spec need that spec to be the editor's: upload, changelog, conflicts.
  - Actions on a release need every spec in it to be the editor's: submit, resubmit, withdraw.
  - A limited editor sees only their own specs' development versions and the releases whose every spec is theirs. An
    unlimited editor, a reader or an approver sees all of them.
  - Never authorize by `session.studio.editorSpecs` without also requiring `studio:editor` (carried from 9a).
- **The changelog is saved as one batch with revisions.** Each entry gets a revision. Saving sends the corrections with
  the revisions they were made against, and a stale one is refused with the newer content shown (record §7.4).
  Corrections are recorded in `edit_log`, with their actor.
- **A conflict is resolved by keeping the approved side ("upstream") or the editor's ("current").** "Combined" needs
  editing in the browser, which is plan 10's. Until then, an editor combines by uploading a workbook that holds the
  combined value and keeping "current". Both choices record their actor.
- **A release's summary is required in both languages.**
- **Staff screens show a person's display name** from `staff_people`. For an actor with no row there (the seed's
  history uses e-mail-shaped actors), they show the actor as stored.
- **9b builds the editor's side of the release screen:** versions, rounds, comments, changelog snapshots, Withdraw and
  Resubmit. 9c adds the queue and the approver's actions on the same screen.
- **The portal depends on the workspace package `@health-dev-portal/importer`,** which reads the upload. It is not a
  new external dependency.

## Global Constraints

- `@ti-engine/web-framework` `^1.63.1`, `@ti-engine/core` `^1.23.0`. No new external dependency. The portal gains the
  workspace dependency `@health-dev-portal/importer`.
- **File and code style:**
  - the EUPL header on every new `.js` file, copied from `packages/portal/bin/portal-server.js:1-16` (each package's own
    sibling for `packages/data` and `packages/importer`);
  - CommonJS; four spaces; double quotes; spaces inside parentheses, brackets and braces;
  - JSDoc on everything exported;
  - `#alias` imports within a package, and `@health-dev-portal/<package>/<name>` across packages.
- **Labels and accessibility.** Every staff text has a label in Bulgarian and English, and every `addFragment` screen
  has an `interface.topbar.<id>` label (the sweep test pins it). WCAG 2.1 AA, checked with axe.
- **Caching and cookies.**
  - Staff responses are never cached (`no-store`), the upload route's included.
  - An anonymous visit to any public page sets no cookie and keeps its `Cache-Control`.
  - Nothing from a non-public version reaches a public page, feed, file or the search index.
  - The staff screens read non-public versions through the data layer's own functions, never through `published.js`,
    which stays the only way public pages read (spec §7).
- **Authorization.** Every action checks the role and the editor's spec limit on the server. Refusals reach the screen
  as label keys (`#studio/refusals`), never as an English sentence or a 500.
- **The actor in every lifecycle call** is the person's key (`session.studio.key`).
- **Data layer.** Every data-layer test runs on SQLite and PostgreSQL (`eachDatabase`). Every new table and column
  stays inside the SQL subset (record §3.2).
- **Data and content.** Synthetic users and data only. Never commit unpublished specification data, `.env`, secrets,
  a model identifier, or the company's host name.
- **Formulas are never evaluated** (`read/raw-cell.js:51-53`, pinned). No external entity in an uploaded file is ever
  resolved.
- **Commits:** `feat(data)`, `feat(importer)`, `feat(portal)`, `test(portal)`, `docs(design)`, with `(HEL-48)` in the
  subject; Task 2's commits carry `(HEL-50)`.

## Review Focus

1. **A file that is not what it claims.**
   - A CSV renamed to `.xlsx`, a workbook whose one sheet is another list, or a workbook of another kind than the spec's
     is refused with a reason, and nothing is written.
   - A module workbook loaded into the wrong module spec is refused too, if the workbook names its spec. Task 3 finds
     out whether it does.
   - Tests in Task 3 and Task 4.
2. **An archive whose declared sizes lie.**
   - A zip whose entries claim small sizes but inflate past the limit is refused while it inflates. The declared sizes
     are never trusted. Test in Task 3.
3. **A CSV that is not UTF-8, or that has hard text.**
   - A register exported in Windows-1251 is refused with a reason, rather than written as mojibake.
   - Quoted commas, quoted line breaks, a missing BOM, and LF line endings are read exactly.
   - Tests in Task 3.
4. **Two editors on one version.**
   - A changelog correction made against an entry that has since changed is refused, and the newer entry is shown.
   - An upload that lands between a correction's read and its save makes that save stale.
   - Tests in Task 1 and Task 7.
5. **A limited editor reaching past their specs.**
   - They cannot resubmit or withdraw from a release that also holds another person's spec.
   - A crafted request naming another person's spec is refused (403) for upload, changelog and conflicts.
   - Tests in Task 5 and Task 10.

## File map

| Path | Responsibility |
|---|---|
| `packages/data/store/schema.js` | migration `0007-editors-round`; `TABLES` |
| `packages/data/store/changelog.js` | entry revisions; `correctChangelog` |
| `packages/data/store/files.js` | `writeSetting` with an actor; `settingChanges` |
| `packages/data/store/carry.js` | an actor on every resolution; the review guard |
| `packages/data/store/development.js` | `listDevelopment`, `lastUpload`, `checkUpload`, `loadUpload` |
| `packages/data/store/releases.js` | `releaseOverview` (a release without its versions' content) |
| `packages/importer/upload/*.js` | `readUpload` with its limits, its worker, the single-list CSV reader |
| `packages/portal/studio/roles.js` | editor rights and the spec limit |
| `packages/portal/studio/refusals.js` | the lifecycle's errors as label keys |
| `packages/portal/studio/people.js` | `namesOf` (display names) |
| `packages/portal/studio/upload.js` | the upload route's handler |
| `packages/portal/studio/development.js` | development versions, anomalies, the changelog |
| `packages/portal/studio/releases.js` | submit, releases, the release screen, withdraw, resubmit |
| `packages/portal/studio/conflicts.js` | conflicts and their resolution |
| `packages/portal/public/fragments/frame-{upload,development,releases,release}.html` | the editor's screens |
| `packages/portal/public/scripts/studio.js` | their Alpine components |

---

### Task 1: The data layer records who corrected, resolved or set what, and reads what the screens need

**Files:**
- Modify: `packages/data/store/schema.js` (migration `0007-editors-round`), `store/copy.js` (keys), `store/changelog.js`,
  `store/files.js`, `store/carry.js`, `store/development.js`, `store/releases.js`
- Test: `packages/data/test/changelog.test.js`, `test/files.test.js` (or the settings test), `test/carry.test.js`,
  `test/development.test.js`, `test/releases.test.js`. Update the schema and copy pins (`schema.test.js`,
  `cli-copy.test.js`: one table more).

**Interfaces:**
- Produces:
  - Migration `0007-editors-round` does two things:
    - adds `revision INTEGER NOT NULL DEFAULT 1` to `changelog_entries`;
    - creates `setting_changes( id TEXT PRIMARY KEY, setting_key TEXT NOT NULL, value TEXT NOT NULL, changed_by TEXT NOT NULL, changed_at TEXT NOT NULL )`.
  - `loadEntries` returns each entry's `revision`. Every write to an entry raises it by one: `refreshChangelog`'s
    update of a detected entry's values, an edit, a drop, a restore.
  - `correctChangelog( db, versionId, corrections, { actor, now } ) → Promise<void>`. `corrections` is an array of:
    - `{ entry, revision, category?, textBg?, textEn?, dropped? }`;
    - `{ add: { category, textBg, textEn, target?, identity? } }`.

    It applies all of them in one batch. It throws `StaleEntryError { entry, revision }` (new, exported) when an entry
    is no longer at its revision, and `RangeError` for an entry not in `versionId`. Frozen and
    under-review versions are refused as the per-entry functions refuse them. It writes one `edit_log` row:
    `edits = JSON { changelog: corrections }` with the actor.
  - `writeSetting( db, key, value, change? )`, where `change` is `{ by, at? }`. With `change`, it writes a
    `setting_changes` row in the same batch. Without it, it writes as today (the catalogue's writes).
    `settingChanges( db, { key, limit = 20 } ) → Promise<Array<{ value, by, at }>>` lists them newest first.
  - `resolveConflict` keeps its signature and only accepts `choose: "upstream" | "current"` (a `TypeError` for
    "combined", which waits for plan 10).
    - `"current"` writes an `edit_log` row `{ conflict: key, kept: "current" }` with the actor.
    - The final delete gets the review guard the edit has, so a version under review is refused.
  - `listDevelopment( db ) → Promise<Array<{ version, spec, kind, base, release: { id, status } | null, anomalies: { blocking, warning }, lastUpload: { actor, at, file } | null }>>`.
    It lists every development version, ordered by spec.
  - `lastUpload( db, versionId ) → Promise<{ actor, at, file } | null>`. It reads the newest `edit_log` row whose edits
    are an upload. Task 4 writes `{ upload: { name, size, sha256 } }`; the older `"workbook"` rows give `file: null`.
  - `releaseOverview( db, releaseId ) → Promise<ReleaseOverview>`. It is `loadRelease` without each version's content:
    - versions `{ id, spec, kind, number, stage, anomalies: { blocking, warning }, conflicts }`;
    - rounds with comments and changelog snapshots;
    - events.

    One query per table, not one per version. Add its typedef to `definitions.types.js`.

- [ ] **Step 1: Write the failing tests** (each on SQLite and PostgreSQL):
  - `correctChangelog applies every correction in one batch and records who made them`: one `edit_log` row with the
    actor; each touched entry is at revision 2.
  - `correctChangelog refuses a correction made against an older revision, and writes nothing`. Two editors read entry
    E at revision 1. The first saves. The second's save throws `StaleEntryError`, and neither its correction nor its
    other corrections are written.
  - `a refresh after an upload makes an open correction stale`: `refreshChangelog` changes a detected entry's values,
    then a correction at the old revision is refused.
  - `writeSetting with a change records who set it, and settingChanges lists it`. Without a change, no row is written,
    as for the catalogue.
  - `resolving a conflict by keeping the current side records who did`, and `refuses to resolve on a version under
    review`.
  - `resolveConflict refuses "combined" until the editing screens exist`.
  - `listDevelopment counts each version's anomalies and names its last upload`.
  - `releaseOverview carries no version content`, and gives the same rounds, comments and events as `loadRelease`.
- [ ] **Step 2: Run them and watch them fail** (`npm test --workspace @health-dev-portal/data`, with `HDP_TEST_POSTGRES_URL` set).
- [ ] **Step 3: Implement.** The migration stays inside the SQL subset: `ALTER TABLE … ADD COLUMN … DEFAULT` and a plain `CREATE TABLE`. `copy.js` gets `setting_changes: "id"`.
- [ ] **Step 4: Run the data suite and watch it pass.** Expected: every existing test still passes, and the table count pins move by one.
- [ ] **Step 5: Commit** `feat(data): the editor's round records who corrected and resolved, with revisions, and reads what the studio shows (HEL-48)`.

---

### Task 2: Settings remember who changed them (HEL-50)

**Files:**
- Modify: `packages/portal/studio/settings.js`, `studio/people.js` (`namesOf`), `public/fragments/frame-settings.html`,
  `public/scripts/studio.js`, `studio/labels.json`
- Test: `packages/portal/test/studio-settings.test.js`, `test/studio-people.test.js` (`namesOf`)

**Interfaces:**
- Consumes: Task 1's `writeSetting( db, key, value, { by, at } )`, `settingChanges`.
- Produces:
  - `namesOf( db ) → Promise<Map<string, string>>` in `#studio/people`. It maps a person key to their display name,
    and every later screen uses it. An actor with no row there is shown as stored.
  - `settingsView` also returns `lastChange: { name, atText } | null`, with `atText` in Sofia time.
  - `saveSettings` passes `{ by: session.studio.key }`.

- [ ] **Step 1: Write the failing tests:**
  - `an admin's save is recorded with who made it and when`: `settingChanges( db, { key: TWO_PEOPLE } )[ 0 ].by` is the
    admin's key.
  - `the Settings screen shows the last change`: the view's `lastChange.name` is the admin's display name, and
    `atText` is in Sofia time.
  - `a refused save records nothing`.
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement,** with a line under the switch: "Last changed by <name>, <time>" in bg and en.
- [ ] **Step 4: Run the portal suite and watch it pass.**
- [ ] **Step 5: Commit** `feat(portal): Settings remember who changed them (HEL-50)`.

---

### Task 3: The importer reads an upload under limits, a single code list included

**Files:**
- Create: `packages/importer/upload/read-upload.js`, `upload/worker.js`, `upload/code-list-csv.js`, `upload/limits.js`
- Modify: `packages/importer/package.json` (export `./upload`), `interpret/code-list-sheet.js` (export
  `readCodeListSheet` through `#code-list-sheet` for the worker, not to the world)
- Test: `packages/importer/test/upload.test.js`, `test/code-list-csv.test.js`

**Interfaces:**
- Produces, from `@health-dev-portal/importer/upload`:
  - `readUpload( bytes, { spec, kind, fileName, limits, catalogue? } ) → Promise<{ version, anomalies, readBlocking }>`.
    - `kind` is `"module" | "rules" | "code-list"`.
    - `version` is the importer's version object, for a code list with only its entries and columns.
    - `readBlocking` is `true` when a blocking anomaly came from reading: the kinds in "This plan's calls". The caller
      then writes nothing.
  - It throws `UploadRefusedError { reason }`, exported, with `reason` one of:
    - `"size"`: `bytes.length > limits.maxBytes`, checked before anything is parsed;
    - `"inflated"`: the inflated bytes, counted while inflating, pass `limits.maxInflatedBytes`;
    - `"time"`: past `limits.timeoutMs`;
    - `"memory"`: the worker passes `limits.maxMemoryMb`;
    - `"format"`: not a workbook or CSV of the kind, or a broken archive;
    - `"encoding"`: a CSV that is not UTF-8;
    - `"spec"`: a one-sheet workbook whose sheet is another list, or a code list file for a module spec;
    - `"sheets"`: a code list workbook with more than one sheet.
  - `DEFAULT_LIMITS = Object.freeze( { maxBytes, maxInflatedBytes, timeoutMs, maxMemoryMb } )`, with the values Step 1
    measures.
  - `readCodeListCsv( text, { spec } ) → { codeList, anomalies }`. It reads the download layout above, and it is the
    exact inverse of `codeListCsv` for the fields that layout carries.
- **The approach.**
  - The worker (`node:worker_threads`, `resourceLimits.maxOldGenerationSizeMb`) does all the reading. The parent
    enforces `maxBytes` before starting it, and terminates it at `timeoutMs`.
  - Inflated size is counted from the bytes JSZip actually produces, never from the archive's declared sizes.
  - A module or rules workbook is read with `readWorkbook` (its tab colours are needed). A one-sheet code list workbook
    is read with `streamSheets`.

- [ ] **Step 1: Measure, then fix the limits.**
  - Measure CL011 as CSV (24.2 MB) and as a one-sheet workbook, plus the largest module (ehospitalization-1.1.1) and
    rules-1.1.1, through `readUpload` in the worker. Record bytes, inflated bytes, time and the worker's peak heap.
  - Choose `DEFAULT_LIMITS` to clear the largest real file with room to spare, and no more:
    - `maxBytes`: the largest file × 1.5, rounded up to a whole MiB;
    - `maxInflatedBytes`: the largest inflated size × 3;
    - `timeoutMs`: the slowest read × 10, and at least 10 s;
    - `maxMemoryMb`: the peak × 2.
  - Put the measurements in the commit body. Task 10 copies them into spec §10.
  - Also find out whether a module workbook names its own spec: a title cell, or the Messages sheet's header. If it
    does, `readUpload` refuses a mismatch with `reason: "spec"`, and a test pins it. If it does not, say so in the
    report; the Upload screen then shows the chosen spec prominently before "Load".
- [ ] **Step 2: Write the failing tests:**
  - `refuses a file over the size limit before reading it` (`reason: "size"`).
  - `refuses an archive that inflates past the limit while its declared sizes are small`: use
    `test/support/archives.js` `withLyingSize`; `reason: "inflated"`.
  - `refuses a read that runs past the time limit`: a tiny `timeoutMs` against a real workbook; `reason: "time"`.
  - `refuses a CSV in Windows-1251`: Cyrillic bytes that are not valid UTF-8; `reason: "encoding"`.
  - `refuses a CSV renamed to .xlsx, and a workbook renamed to .csv` (`reason: "format"`).
  - `refuses a one-sheet workbook whose sheet is another list` (`reason: "spec"`), and `one with two sheets`
    (`reason: "sheets"`).
  - `a list's CSV from the public download reads back to the same entries`. This is the round trip:
    `readCodeListCsv( codeListCsv( list ) )` gives the same `entries` and `columns`. It holds with and without a BOM,
    with LF line endings, and with quoted commas and line breaks in Bulgarian descriptions.
  - `a missing sheet or header is a reading blocker` (`readBlocking: true`). `a repeated key is a reading blocker`, and
    its row is not silently dropped.
  - `an external entity in a workbook's XML is never resolved`: a sheet whose XML declares
    `<!ENTITY x SYSTEM "file:///…">` reads with the entity unexpanded or refused, and no file is opened.
  - `a formula's cached value is read and the formula is never run` (an upload-level copy of the existing pin).
- [ ] **Step 3: Run them and watch them fail** (`npm test --workspace @health-dev-portal/importer`).
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run the importer suite and watch it pass.**
- [ ] **Step 6: Commit** `feat(importer): an upload is read in a worker under size, inflation, time and memory limits, a single code list included (HEL-48)`.

---

### Task 4: The data layer checks an upload, then loads it

**Files:**
- Modify: `packages/data/store/development.js`
- Test: `packages/data/test/development.test.js` (the upload cases), `test/upload.test.js` (new)

**Interfaces:**
- Consumes: Task 3's `readUpload` result, and Task 1's `lastUpload`.
- Produces:
  - `checkUpload( db, store, spec, read ) → Promise<{ changes: { added, changed, removed }, anomalies }>`. It writes
    nothing.
    - It compares the uploaded content with the development version, or with what `startDevelopment` would copy when
      there is none.
    - It runs `checkContent` on the result.
    - It returns the read's anomalies together with the check's.
  - `loadUpload( db, store, spec, read, { actor, now, file: { name, size, sha256 } } ) → Promise<{ anomalies }>`.
    - It refuses, with `UploadSpecError { reason }` (exported, `reason` ∈ `unknown | kind | nomenclatures | blocked`)
      and nothing written:
      - an unknown spec;
      - a spec of another kind;
      - `nomenclatures`;
      - a `read.readBlocking`.
    - For a code list, it keeps the list-level fields from the development version: status, dynamic, visibility,
      remark, `name.en`.
    - Otherwise it calls the existing `loadIntoDevelopment` path, but without `ensureSpec`'s insert. Its `edit_log` row
      is `{ upload: file }`.
  - `loadIntoDevelopment` stays as it is for `hdp-migrate` and the tests that call it.

- [ ] **Step 1: Write the failing tests** (both databases):
  - `checkUpload counts what an upload would change and writes nothing`. Afterwards the version's content hash,
    changelog and `edit_log` are unchanged.
  - `loadUpload refuses an unknown spec, another kind, the nomenclatures workbook and a file that could not be read, and
    writes nothing`.
  - `loadUpload keeps a code list's status, visibility, remark and English name from the development version`.
  - `loadUpload records the file's name, size and hash with its actor`, read back through `lastUpload`.
  - `loadUpload into a version under review is refused` (`UnderReviewError`).
  - `a downloaded list uploaded unchanged changes nothing`: `checkUpload` reports zero changes, and `loadUpload` adds no
    changelog entry.
- [ ] **Step 2: Measure the load.** Time `loadUpload` of CL011 (39,005 entries) into the seed's development version, and
  record how long it holds the event loop.
  - If it holds it for more than 2 s, write the number into the task report and stop for the controller's ruling
    before Task 6. The upload route serves the public site's process too.
- [ ] **Step 3: Run the tests and watch them fail; implement; run the data suite and watch it pass.**
- [ ] **Step 4: Commit** `feat(data): an upload is checked before it is loaded, into an existing spec of its kind, with its file recorded (HEL-48)`.

---

### Task 4b: A large list loads without holding the server

Added on 2026-11-20 by the controller's ruling after Task 4's measurement. Loading CL011 (39,005 entries) holds the
event loop for the whole call on SQLite:
- 5.3 s into an existing development version, unchanged;
- 7.3 s with 800 differences;
- 14.9 s when it starts the development version;
- peak RSS 1.1–1.2 GB.

About 5 s of a load is the existing `storeContent` and `recheckVersion`, which already run on every edit of a version.
So an edit of CL011 by any route holds the public site's process too.

**Files:**
- Modify: whichever of `packages/data/store/versions.js`, `store/editing.js`, `store/changelog.js`,
  `store/development.js`, `packages/importer/importer/check-content.js` and `packages/spec-model/model/*` the profile
  points to.
- Create: `scripts/measure-large-list.js`. It is a measurement script, not a test: it prints the numbers, asserts none,
  and runs on a copy of the seed.

**Interfaces:**
- Consumes and produces: none new. Every data-layer function keeps its signature and its behaviour, and the whole data
  suite stays green unchanged.

- [ ] **Step 1: Profile.** Use `node --cpu-prof` plus a heap measurement on a copy of the portal seed. Cover three
  paths:
  - `loadUpload` of CL011 into an existing development version, unchanged and with 800 differences;
  - the start-development path;
  - one `applyEdits` of one CL011 entry.

  Name the functions that take the time and the memory, and say whether each one is linear or worse in the number of
  items.
- [ ] **Step 2: Fix the hotspots at their root.** The target, for an upload of CL011 into an existing development
  version on SQLite:
  - no synchronous stretch longer than 2 s;
  - peak RSS under 600 MB;
  - the start-development path under 4 s;
  - one `applyEdits` on CL011 under 500 ms.

  Keep every write's atomicity and every guard.
- [ ] **Step 3: Pin the shape, not the clock.** Add a test that fails if a fixed hotspot comes back. For example, count
  the calls or queries per item, or compare the work for 10,000 items against 20,000 and require it to stay
  proportional. A timing threshold in a test would be flaky.
- [ ] **Step 4: Measure again.** Run `scripts/measure-large-list.js` and put the before-and-after table in the commit
  body.
  - If the target cannot be met by fixing the code, stop. Report what is left and why. The controller brings Boris the
    option of loading in a worker thread with its own connection before Task 6.
- [ ] **Step 5: Run the data, importer, spec-model and portal suites** (PostgreSQL included) and lint.
- [ ] **Step 6: Commit** `perf(data): a large list loads and edits without holding the server (HEL-48)`.

---

### Task 4c: A large list's writes reach PostgreSQL in few round trips

Added on 2026-11-20 by Boris's decision after Task 4b, which measured SQLite only. No deployment runs SQLite (record
§10.4): the development deployment uses D1 through the SQL gateway, and the launch deployment uses PostgreSQL.

On PostgreSQL, the driver's `batch` sends each statement as its own round trip inside one transaction
(`packages/data/db/postgres-driver.js`, `batch`). So a CL011 load sends about 39,006 single-row UPDATEs one at a time,
while holding the version's lock. Starting a development version inserts 39,012 rows twelve to a statement.

Boris's decisions (2026-11-20):
- Keep Task 4b's fixes, including the SQLite driver's turn of the event loop before each call.
- Measure the same paths on PostgreSQL. If the writes are slow there, send them as multi-row statements.
- About 1 s to save one entry of the largest list is accepted. Going under 0.5 s needs per-item editing or a revision
  counter, a schema change: HEL-52, not this plan.
- No worker thread.

**Files:**
- Modify: `scripts/measure-large-list.js`. It gains a database target: the seed copied into a fresh PostgreSQL database
  through `copyDatabase` (`hdp-copy`), with the URL taken from the environment and never printed.
- Modify: whichever of `packages/data/store/versions.js` (the statement builders) and
  `packages/data/db/postgres-driver.js` the measurement points to.
- Test: `packages/data/test/large-list.test.js`.

**Interfaces:**
- Consumes and produces: none new. Every data-layer function keeps its signature and its behaviour.
- The same SQL runs on SQLite, PostgreSQL and D1. A multi-row statement stays inside the SQL subset (record §3.2) and
  under the bound-parameter limit in `packages/data/db/database.js`, as the twelve-row INSERT already does.

- [ ] **Step 1: Measure on PostgreSQL.** Measure Task 4b's paths against the local test container:
  - `loadUpload` into an existing development version, unchanged and with 800 differences;
  - `startDevelopment`;
  - `loadUpload` that starts the development version;
  - one `applyEdits`;
  - `checkUpload`.

  For each path, report:
  - total time, longest stretch and peak RSS;
  - the number of statements and round trips;
  - the time inside the write transaction.

  Report the measured time per round trip. Compute, labelled as an estimate, what the same round trips cost at 0.5 ms
  and 1 ms of added network latency. A local container is a floor, not a data centre.
- [ ] **Step 2: Decide from the numbers.** If round trips are most of a write transaction's time, or a load's
  transaction exceeds 2 s locally, send the writes as multi-row statements. Then measure again on both databases.
  - If the multi-row form costs SQLite more than it saves PostgreSQL, say so with the numbers. Task 4b measured a
    multi-row upsert at 1,169 ms against 983 ms single-row on SQLite.
  - If the numbers show no change is needed, change no data-layer code and commit the script and the numbers.
- [ ] **Step 3: Pin the shape.** In `large-list.test.js`, on both databases, assert the number of statements a load of
  n entries sends. It must stay proportional to n divided by the rows per statement, not to n. A timing threshold
  would be flaky.
- [ ] **Step 4: Same results.** The results must be identical on both databases, old against new, as in Task 4b:
  return values, items with revisions and hashes, content hashes, anomalies, changelog and edit log.
- [ ] **Step 5: Run the data, importer, spec-model and portal suites** (PostgreSQL included) and lint.
- [ ] **Step 6: Commit** `perf(data): a large list's writes reach PostgreSQL in few round trips (HEL-48)`, with the
  before-and-after table in the body. If no data-layer change was needed, commit
  `test(data): measure a large list on PostgreSQL (HEL-48)` instead.

---

### Task 5: The studio knows an editor's rights, and says why it refuses

**Files:**
- Modify: `packages/portal/studio/roles.js`, `studio/refusals.js`, `studio/manager.js`
  (the `config` view's `studio.editor` flag, and the sidebar mapping), `studio/labels.json`,
  `public/fragments/components/component-sidebar.html` (the editor's entries, hidden until their screens exist)
- Test: `packages/portal/test/unit/studio-roles.test.js`, `test/unit/studio-refusals.test.js`

**Interfaces:**
- Produces, from `#studio/roles`:
  - `isEditor( roles ) → boolean`, true when `roles` hold `studio:editor`.
  - `editorSpecsOf( session ) → null | string[]`. `null` means every spec; it is never read without `isEditor`.
  - `requireEditor( session )`, which refuses with 403 `E_SEC_UNAUTHORIZED_ACCESS`.
  - `requireSpecOf( session, spec )`, which also checks the limit, with 403.
  - `requireReleaseOf( session, release )`: every version's spec must be the editor's, with 403.
  - `canSeeRelease( session, release ) → boolean`. It is true for a reader, an approver or an unlimited editor, and for
    a limited editor only when every spec of the release is theirs.
  - `canSeeSpec( session, spec ) → boolean`.
- Produces, from `#studio/refusals`: `refusalOf( error )` also maps these to label keys under `studio.refused.*`, each
  with bg and en text:
  - `UnderReviewError` → `under-review`;
  - `FrozenVersionError` → `frozen`;
  - `StaleEntryError` and `EditConflictError` → `stale`, as a 409;
  - each `SubmissionRefusedError` rule → `submit.<rule>`. The response's `details` is the first rule's key, and
    `data.reasons` lists every `{ version, rule }`;
  - `UploadRefusedError` and `UploadSpecError` reasons → `upload.<reason>`;
  - the lifecycle's known `TypeError` sentences, by pattern, as Task 6 of 9a did.

- [ ] **Step 1: Write the failing tests:**
  - the roles helpers over every 9a test identity, plus `editor-cl009` for CL009 and for e-Prescription;
  - `a limited editor cannot act on a release that also holds another's spec`;
  - `editorSpecs without studio:editor grants nothing`. This covers a session whose roles a failed refresh cleared;
  - `each lifecycle error reaches the client as its label key, never as a 500`;
  - `every refusal key the code raises has bg and en text`, which extends 9a's sweep.
- [ ] **Step 2: Run them and watch them fail; implement; run the portal suite and watch it pass.**
- [ ] **Step 3: Commit** `feat(portal): the studio knows an editor's specs, and names every lifecycle refusal (HEL-48)`.

---

### Task 6: The upload route and the Upload screen: check, then confirm

**Files:**
- Create: `packages/portal/studio/upload.js`, `public/fragments/frame-upload.html`
- Modify: `packages/portal/package.json` (`@health-dev-portal/importer`), `bin/portal-server.js` (register the route
  before `super.defineWebApplicationRoutes()`; `upload` limits in the service configuration), `studio/manager.js` (the
  `upload` fragment, `roles: [ "studio:editor" ]`; the `upload-specs` view), `public/scripts/studio.js`
  (`tiStudioUpload`), `studio/labels.json`
- Test: `packages/portal/test/studio-upload.test.js`

**Interfaces:**
- Consumes:
  - Task 3: `readUpload`, `DEFAULT_LIMITS`;
  - Task 4: `checkUpload`, `loadUpload`;
  - Task 5: `requireEditor`, `requireSpecOf`, `refusalOf`, `canSeeSpec`.
- Produces:
  - `POST /app/upload/:spec?step=check|load`.
    - The request carries:
      - the body: the file's bytes, `Content-Type: application/octet-stream`;
      - `X-Upload-Name`: the file's name, whose extension picks CSV or workbook;
      - `x-xsrf-token`.
    - The body is read from the request stream under `limits.maxBytes`. Past the limit, reading stops and the answer
      is 413 `upload.size`, with nothing parsed or written.
    - It answers `{ isSuccessful, data: { step, spec, changes, anomalies, written } }`, with `no-store`.
    - Refusals go through the framework's error handler (`next( exceptions.raise( … ) )`), so the shell shows them.
  - The service configuration `upload: { maxBytes, maxInflatedBytes, timeoutMs, maxMemoryMb }` defaults to
    `DEFAULT_LIMITS`. Tests pass smaller values.
  - The `upload-specs` view lists the specs the editor may upload into, `nomenclatures` excluded, with each spec's kind
    and its development version's state.
- **Measure first** (Step 1): a body with `Content-Type: application/octet-stream` reaches a route registered before
  `super.defineWebApplicationRoutes()` unread by the framework's JSON and urlencoded parsers. It still passes its
  session, CSRF (header token), origin check, protection and role refresh. Write the measurement as a test that pins
  it.

- [ ] **Step 1: Write the failing tests** (HTTP, against a started portal; `startPortal` with small `upload` limits):
  - `the raw body reaches the route behind the framework's sign-in, CSRF and role refresh`. An anonymous request, a
    request without a token, and one whose role was taken away mid-session are refused as the framework refuses.
  - `check reads and reports and writes nothing`: for CL009 as CSV in the download layout, the answer carries
    `changes` and `anomalies`, and the version's content hash and `edit_log` are unchanged.
  - `load writes and records the upload`, with `lastUpload`'s name and actor.
  - `refuses a file over the size limit with 413 and writes nothing`.
  - `refuses an inflation bomb, a file of the wrong kind, a Windows-1251 CSV and a sheet of another list, each with its
    label`.
  - `a limited editor uploading into another's spec is refused` (403), and `the nomenclatures spec is never offered or
    accepted`.
  - `a version under review is refused with its label`.
  - `with sign-in off, the upload route answers as an address that is none`, as 9a's studio-off test does for every
    studio address.
- [ ] **Step 2: Run them and watch them fail.**
- [ ] **Step 3: Implement.**
  - **The screen:**
    - choose a spec (a limited editor sees only theirs) and a file;
    - "Провери / Check" shows the anomalies, blocking ones first, and the counts;
    - "Зареди в разработка / Load into development" is enabled only after a check of that same file, and sends it
      again with `?step=load`.
  - **What the screen also says:**
    - the limits;
    - that a workbook's Change Notes sheet is not read;
    - for a code list, that its own fields stay as they are.
  - **The client.** It calls the route with `fetch`, the CSRF header from the `ti-xsrf-token` cookie, and the same
    double-submit guard as 9a's writes.
- [ ] **Step 4: Run them and watch them pass;** run the portal suite.
- [ ] **Step 5: Commit** `feat(portal): an editor uploads a workbook or a code list, checked first, then loaded (HEL-48)`.

---

### Task 7: Development versions and their changelog

**Files:**
- Create: `packages/portal/studio/development.js`, `public/fragments/frame-development.html`
- Modify: `studio/manager.js` (the `development` fragment, `roles: [ "studio:editor", "studio:reader", "studio:approver" ]`;
  the views `development` and `development-version`; the service `changelog-save`), `public/scripts/studio.js`
  (`tiStudioDevelopment`), `studio/labels.json`
- Test: `packages/portal/test/studio-development.test.js`

**Interfaces:**
- Consumes:
  - Task 1: `listDevelopment`, `lastUpload`, `loadAnomalies`, `loadEntries` with revisions, `correctChangelog`;
  - Task 5: the role helpers; Task 2: `namesOf`.
- Produces:
  - The `development` view gives the versions the person may see, by `canSeeSpec`. Each one has its spec, its base,
    its release status, its anomaly counts, and its last upload: name, time and file.
  - The `development-version` view (`?spec=`) gives the anomalies and the changelog entries, each with its `revision`.
    An entry shows category, target, before and after values, origin, dropped and flagged, and marks a missing
    translation. It also gives the count of open conflicts and whether the version can be submitted.
  - The `changelog-save` service takes `{ version, corrections }` and calls `correctChangelog`. It requires
    `requireSpecOf` for the version's spec.

- [ ] **Step 1: Write the failing tests:**
  - `an editor sees their specs' development versions, a limited one only theirs, a reader all`.
  - `the changelog saves in one batch and records who saved it`.
  - `a save against an entry that changed since it was read is refused with stale, and the newer entry is returned`.
  - `a correction on another's spec is refused` (403), and `on a version under review` (`under-review`).
  - `a missing translation is marked`, and `a dropped entry stays visible, marked dropped`.
- [ ] **Step 2: Run them and watch them fail; implement; run them and watch them pass;** run the portal suite.
- [ ] **Step 3: Commit** `feat(portal): development versions and their changelog in the studio (HEL-48)`.

---

### Task 8: Submit, my releases, and the release screen's editor side

**Files:**
- Create: `packages/portal/studio/releases.js`, `public/fragments/frame-releases.html`, `frame-release.html`
- Modify: `studio/manager.js` (the fragments `releases` and `release`; the views `releases` and `release`; the services
  `release-submit`, `release-resubmit` and `version-withdraw`), `public/scripts/studio.js`, `studio/labels.json`
- Test: `packages/portal/test/studio-releases.test.js`, `test/support/rounds.js` (new: helpers that make a returned
  release, and a release that holds two specs)

**Interfaces:**
- Consumes:
  - Task 1: `releaseOverview`, `listReleases`;
  - the data layer's `submitRelease`, `submitRound` and `withdrawVersion`;
  - Task 5: the role helpers and `refusalOf`; Task 2: `namesOf`.
- Produces:
  - The `releases` view gives the releases the person may see (`canSeeRelease`), with the returned ones the person
    submitted first. Each one has its status, its summary, its versions, and its last round: who submitted it, when,
    the decision, and the number of comments.
  - The `release` view (`?id=`) gives `releaseOverview` with display names and Sofia times. It includes the editor's
    actions, as booleans: `canWithdraw` per version, and `canResubmit`.
  - The `release-submit` service takes `{ versions, summary: { bg, en } }`. Both summary languages are required (422
    `submit.summary`), and every version's spec must be the editor's.
  - The `release-resubmit` service takes `{ release }` and calls `submitRound`. The `version-withdraw` service takes
    `{ version }` and calls `withdrawVersion`. Both require `requireReleaseOf`.
  - A `SubmissionRefusedError` answers 422 with every reason, each with its label, so the screen can list them.

- [ ] **Step 1: Write the failing tests:**
  - `an editor submits two development versions with a summary in both languages`.
  - `a summary in one language is refused`.
  - `a version with a blocking anomaly or an open conflict is refused, with the reason named`.
  - `an editor sees what was returned, with the comments and who wrote them`.
  - `an editor resubmits a returned release after correcting it, and it is a new round`.
  - `an editor withdraws a version from a returned release, and a release left empty is abandoned`.
  - `a limited editor cannot resubmit or withdraw from a release that also holds another's spec, and does not see it`.
  - `a reader sees every release and can act on none`.
- [ ] **Step 2: Run them and watch them fail; implement; run them and watch them pass;** run the portal suite.
- [ ] **Step 3: Commit** `feat(portal): an editor submits, sees what was returned, resubmits and withdraws (HEL-48)`.

---

### Task 9: Conflicts

**Files:**
- Create: `packages/portal/studio/conflicts.js`
- Modify: `public/fragments/frame-development.html` (the conflicts section), `studio/manager.js` (the `conflicts` view
  and the `conflict-resolve` service), `public/scripts/studio.js`, `studio/labels.json`, `test/support/rounds.js` (a
  conflicted development version: approve a release while the development version changed the same item)
- Test: `packages/portal/test/studio-conflicts.test.js`

**Interfaces:**
- Consumes: the data layer's `listConflicts` and `resolveConflict` (`"upstream" | "current"`, Task 1); Task 5's helpers.
- Produces:
  - The `conflicts` view (`?version=`) lists one entry per item. Each entry shows the item's key and its base, upstream
    and current values, as the fields that differ among the three.
  - The `conflict-resolve` service takes `{ conflict, choose, revision }`. It requires `requireSpecOf` for the
    conflict's version.

- [ ] **Step 1: Write the failing tests:**
  - `an editor sees each conflict with its three values`.
  - `keeping the approved side applies it and records who did`.
  - `keeping their own records who did`.
  - `a stale revision is refused`.
  - `combined is refused until plan 10`.
  - `a conflict on another's spec is refused`.
  - `a version with an open conflict cannot be submitted, and can once it is resolved`.
- [ ] **Step 2: Run them and watch them fail; implement; run them and watch them pass;** run the portal suite.
- [ ] **Step 3: Commit** `feat(portal): an editor resolves the conflicts an approved change caused (HEL-48)`.

---

### Task 10: The access table, accessibility, the record, and the framework card

**Files:**
- Modify: `packages/portal/test/studio-access.test.js` (the table gains every 9b view and service, and `editor-cl009`
  on CL009 and on another spec), `test/a11y.test.js` (Upload, Development, Releases and a release, signed in as
  `editor`, in both languages)
- Modify: `docs/superpowers/specs/2026-11-18-staff-area-design.md`:
  - §6.3: check, then confirm; the CSV layout; reading blockers; list-level fields;
  - §6.5: no "combined" until plan 10;
  - §10: the limits as measured.
- Modify: `docs/superpowers/specs/2026-10-14-portal-foundation-design.md`: §5.3/§5.4 (blocking anomalies by where they
  are found), §5.6, §7.5 (revisions and the actor), §7.11, §10.1 (the limits)
- Modify: `packages/portal/README.md` (the studio: upload, its limits, the CSV layout), `packages/portal/.env.example`
  (if the limits are configurable from the environment)

- [ ] **Step 1: Write the access table:** every 9b view and service × `anonymous`, `nobody`, `reader`, `editor`,
  `editor-cl009` (own spec and another's), `approver`, `admin` and `config-admin`. It is checked over HTTP, and every
  refused cell leaves the data as it found it.
- [ ] **Step 2: Extend axe** over the new screens, signed in as `editor`, in both languages. Fix any violation; never
  switch a rule off.
- [ ] **Step 3: Run the whole definition of done:** `npm ci`, `npm run fixtures:fetch`, `npm run lint`, and `npm test`
  with `HDP_TEST_POSTGRES_URL`. Quote the numbers.
- [ ] **Step 4: Update the record, the spec, the README and `.env.example`.** The controller files the CA card in
  ti-engine: "web-framework: an application receives a file larger than the JSON limit through its services". It names
  this plan's own route as the cost, under CA-11, and its ID goes in the PR body.
- [ ] **Step 5: Commit** `test(portal): every 9b screen and service refused to every role that may not use it (HEL-48)`
  and `docs(design): the record follows the editor's round as built (HEL-48)`.

---

## Deliberately not in this plan

- **The approver's round (9c):**
  - the queue as the landing screen;
  - approve, return, promote, the planned date, abandon, retire;
  - the approver's side of the release screen;
  - the drawn differences from the base.
- **Editing in the browser** (plan 10), and with it the "combined" conflict resolution.
- **The release screen's "differences from the base"** (§6.2) is 9c's: an approver reads them. 9b shows the changelog.
- **Email notices** (record §7.4: later).
- **A framework upload facility.** It is a CA card (Task 10), not part of this plan.
- **Reading a workbook's Change Notes into the changelog on upload.**
