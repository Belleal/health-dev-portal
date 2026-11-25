# @health-dev-portal/portal

The portal's public website (plans 8a, 8b and 8c; design record §8): every published specification version by stage,
each message element by element with its XSD and a sample, the code lists, the errors, the changes, the generated XSDs
and downloads of every module version, the guides and the FAQ, the environments' status, and a search across all of it,
in Bulgarian at `/bg/` and English at `/en/`.

- **One server**, `PortalServer` (`bin/portal-server.js`), a ti-engine `TiWebServer` whose web application is the staff
  area, the studio, at `/studio/` (plan 9a; `studio/manager.js`), with its screens at `/app/…`.
- **Server-rendered pages**, readable without JavaScript, built with web-content's escaping `html` template. One
  stylesheet and one small deferred script, each by its content hash; nothing inline.
- **No cookie on any public page for a visitor who is not signed in**, so every page can be cached (design record
  §10.1). A signed-in member of staff gets their session's cookie on every response, which keeps theirs private.
- **The data** is read through `@health-dev-portal/data/published`, which decides what is public.
- **Links follow the stage shown** (design record §4.8): a module page links each code list and the rules at their
  version in the stage it shows, else the nearest stage further on, and a list's "used in" names the module versions of
  its stage; a page in previous production reads a list's version there where it has one, else the one in production.
  A version's frozen resolution record is never what a page links by.

## Running it

It needs a database, a file store and a Redis.

1. **Build the seed.** The tests' seed is a good database to look at: the public production set, plus the lifecycle of
   plan 8a's decision 13 (e-Prescription 1.5.2 in testing, CL007 1.5.34 in production). Then copy it, so the running
   server does not hold the file the next test run rebuilds:

   ```bash
   npm run fixtures:fetch
   npm test --workspace packages/portal      # its pretest builds .fixtures/portal/
   cp -r .fixtures/portal .fixtures/portal-dev
   ```

   To build the seed without running the suite, run the script `pretest` runs, from the repository's root:

   ```bash
   node packages/portal/test/support/build-seed.js
   ```

   `.env.example` already points a local run at the copy: `HDP_DATABASE_URL` is `sqlite:../../.fixtures/portal-dev/seed.sqlite`
   and `HDP_FILES_DIR` is `../../.fixtures/portal-dev/files`, both relative to `packages/portal`.

2. **Start a Redis.** The framework's cache needs one to start, even though an anonymous visit never writes to it:

   ```bash
   docker run -d --rm --name hdp-redis -p 6379:6379 redis:8-alpine
   ```

   Measured (plan 8a, task 3): without a Redis, `npm start` never listens — core's Redis client retries the connection
   with a growing back-off (46 `ECONNREFUSED` in 40 s) and the start never completes. With one (`redis:7-alpine` on
   another port, measured), it listens within about 2 s, answers `/` and `/bg/…`, and the cache still holds no key
   after anonymous requests. The portal needs no Redis module.

3. **Configure it.** Copy `.env.example` to `.env` in this folder; every variable is explained there. `HDP_DATABASE_URL`
   and `TI_WEB_PUBLIC_URL` are required: without either the server refuses to start. The environment, in short:

   | Variable | Meaning |
   |---|---|
   | `TI_INSTANCE_CLASS` | The class core's start-instance constructs: `bin/portal-server.js`. |
   | `HDP_DATABASE_URL` | Where every page is read from (required): `sqlite:<path>` or `postgres://user@host:5432/database`. A URL with a password belongs in the deployment's secret store, never in a file. |
   | `HDP_FILES_DIR` | The file store, by content hash. Default: `.files` under `packages/portal`. |
   | `HDP_CONTENT_DIR` | The guides and the questions. Default: the repository's `content/`, which is what a deployment serves. |
   | `TI_WEB_PUBLIC_URL` | The public origin every absolute link is written from (required): canonical addresses, `hreflang`, feeds. |
   | `TI_WEB_USE_TLS`, `TI_WEB_HOST`, `TI_WEB_PORT` | Plain HTTP on `127.0.0.1:3000` here; in a deployment TLS ends in front of the container. |
   | `TI_WEB_AUTH_METHODS` | Empty in `.env.example`: no sign-in method, so no studio (see *The studio*). |
   | `TI_MESSAGE_EXCHANGE_ENABLED`, `TI_SERVICE_HEALTH_CHECK_ENABLED`, `TI_WEB_JOBS_TRIGGER` | `false`, `false`, `off`: one instance, no mesh, no heartbeat, no scheduled jobs. |
   | `TI_MEMORY_CACHE_REDIS_HOST`, `TI_MEMORY_CACHE_REDIS_PORT` | The framework's cache; without a Redis the start never completes (step 2). |
   | `TI_LOCALIZATION_TIME_ZONE` | `Europe/Sofia`: a day is a calendar day there (design record §7.12). |

   The shell's environment beats the file: core never overrides a variable that is already set, so a stale `export`
   silently wins.

4. **Start it**, and open <http://localhost:3000/>:

   ```bash
   npm start --workspace packages/portal
   ```

## The studio

The studio is the staff area, where the team gives people roles and sets the portal's settings and the environments'
status (plan 9a), and where an editor uploads a workbook or a code list, corrects the changelog, submits, withdraws and
resubmits, and settles conflicts (plan 9b; the approver's screens follow). Its design is the staff-area design record,
`docs/superpowers/specs/2026-11-18-staff-area-design.md`.

- **Address.** `/studio/`. No public page links to it or names it; staff reach it by the address.
- **Sign-in.** Microsoft Entra ID (`openid-azure`) in production, set by the `TI_AZURE_AUTH_*` variables in
  `.env.example`. In development and the tests, the framework's local method (`TI_WEB_AUTH_METHODS=local`, with
  `TI_WEB_AUTH_LOCAL_USERS_PATH` naming a users file). Signing in grants nothing.
- **The first admin** is whoever `TI_WEB_AUTH_ADMINS` names. They give everyone else a role on the People screen, which
  cannot take theirs away: it comes from configuration. Keep `TI_WEB_AUTH_ADMINS` set: it is the way back if every
  studio admin grant is removed.
- **Upgrading.** Run `hdp-migrate` on the database before starting a new version of the portal: the portal does not
  migrate when it starts. Two migrations since the studio break something when they are missed:
  - `0006-staff` (plan 9a), before sign-in is switched on. Without it every sign-in is refused: the studio records each
    sign-in (`recordSignIn`) in a table that does not exist yet.
  - `0007-editors-round` (plan 9b) adds a revision to every changelog entry (`changelog_entries.revision`), which the
    studio saves a correction against, and the history of each setting (`setting_changes`). The public site needs it too:
    a spec's changelog page and its comparison read every entry with its revision, and answer 500 without the column
    (measured on a copy of the seed without it: `/bg/changes/e-prescription` and `/en/changes/CL008` answered 500, the spec
    pages and the changes index 200; after `hdp-migrate`, all 200). So do a module version's fixed files that are not made
    yet: a message's schema and sample tab, and a version's zip, model and XML downloads, which read the changelog
    (`publishedChangelog`) to make the file on the first request.
- **Roles.** `reader`, `editor`, `approver` and `admin`, as in the design record §10.1. An editor may be limited to named
  specs. Roles are read on every request, so a change takes effect on the person's next one. Beyond the landing, which
  names the person and their roles: an admin has People, Settings and Environment status; an editor has Upload,
  Development and Releases; a reader and an approver read Development and Releases. A limited editor acts only on their
  own specs, and on a release only when every spec in it is theirs. Settings records who changed the self-approval
  setting, and when.
- **Upload** (`/app/upload`). A module's or the rules' workbook (`.xlsx`), or one code list as a CSV or a one-sheet
  workbook, into the chosen spec's development version, which it starts when there is none. **Check** reads the file and
  says what it would change, writing nothing; **Load into development** sends the same file again and writes it. Load
  waits for a check of that very file for that spec. The whole nomenclatures workbook is never offered or accepted, and
  a version under review is not loaded over.
  - **The route.** The file goes as raw bytes to the portal's own `POST /app/upload/:spec?step=check|load`, its name
    percent-encoded in `X-Upload-Name`: the framework reads every service's body as JSON under 1 MiB, and has no file
    upload (CA-598).
  - **The CSV layout** is the portal's own download: UTF-8 with a BOM, CRLF line endings, and the header `key,
    description_bg, description_en, display_bg, display_en, <the list's columns>, since, valid_until`. A list downloaded
    from the public site and uploaded unchanged changes nothing. Columns are matched to the list's by title, and a new
    one goes after the last. The file names no list, so check the spec the screen names before Load.
  - **A code list's own fields stay:** its status, whether it is dynamic, its visibility, its remark and its English
    name, and from a CSV also its Bulgarian name and notes. The file brings the entries and the columns. A workbook's
    Change Notes sheet is not read.
  - **A file that cannot be read whole** (a missing sheet or column, a key twice) is refused with what to mend, and
    nothing is written. A blocking anomaly the content check finds is saved with the version, and stops it being
    submitted.
  - **Text no database column can store** is refused as not a file of this kind, at Check as at Load, and nothing is
    written: U+0000 anywhere in the file's text (a CSV's, or a workbook's, where `_x0000_` decodes to it), and an item's
    key longer than 1,024 bytes (PostgreSQL's index rows stop at 2,704 bytes, measured in record §10.1).
  - **Until its check is written**, a loaded version holds one blocking anomaly that says so ("the check has not been
    written yet"), in the screen's language, so that it cannot be submitted with content nothing has checked. The check
    replaces it a moment later; one that stays means the load did not finish, and the file is uploaded again.
- **Upload limits.** A file of up to 35 MiB; a workbook's parts of up to 89.4 MiB once inflated; up to 40.3 s and 362 MB
  of heap to read it, in a worker thread; and two uploads at once, the next refused with "try again shortly". Each was
  measured on the largest real files (staff-area design §10). They are the service configuration's `upload` block
  (`maxBytes`, `maxInflatedBytes`, `timeoutMs`, `maxMemoryMb`, `concurrent`), not environment variables: core's
  start-instance reads the configuration from the JSON file `TI_INSTANCE_CONFIG` names, relative to this folder. A name
  that is not a limit, or a value that is not a positive number, stops the start.
- **Development** (`/app/development`) lists the development versions a person may see, with each one's anomalies,
  conflicts and changelog. An editor of the spec corrects the changelog, all corrections in one save, and one made on an
  entry that has changed since is refused with the entry as it is now. An editor submits versions as a release, with a
  summary in both languages, and keeps the approved side or their own of each conflict.
  - **A long changelog** comes a hundred entries at a time, in its own order, which is the order it is published in:
    the screen says how many it shows of how many, and how many of all lack a translation or are flagged to check, and
    **Show more** adds the next hundred after them, with focus on the first it adds. A save, or a conflict settled,
    reads again as many pages as were shown, so the entry just corrected stays on the screen.
- **Releases** (`/app/releases`) lists the releases a person may see, those returned to them first. On a returned
  release its editor resubmits it as a new round, or withdraws a version, which the screen asks about first. A release
  left empty is abandoned.
- **Not yet.** Anomaly messages are in English, as the importer writes them (HEL-55). The framework takes the CSRF token
  from the query string too (CA-597), and some of its glass theme's text is below AA contrast (CA-594).
- **Language.** Bulgarian first, with English: a session starts in Bulgarian, and `/language/en` switches it.
- **Times** on staff screens are Sofia time, whatever zone the server runs in.
- **With sign-in off.** An empty `TI_WEB_AUTH_METHODS`, or one whose methods are all dropped by the framework as
  unconfigured (an OpenID provider with no client ID), switches the studio off, and the public site runs on. Every studio
  address then answers exactly as `/bg/nope` does: the pages' 404 for a GET or a HEAD, and the framework's own answer
  for any other method. Neither redirects, with one exception, which `/bg/nope` shares. A request of any other method
  marked as htmx's (`HX-Request: true`), when the framework answers it with its 404, gets `HX-Redirect` to
  `/studio/not-found`. That happens without a token for an OPTIONS, and for a POST or a PUT only with a session from
  before. The framework names its home there, which is CA-593. An anonymous visitor gets no cookie. A request that
  carries a session left from before sign-in was switched off gets that session's cookie renewed, as at any address.
  A name the framework does not know is not dropped, so a misspelt method keeps the studio on with no way to sign in.

**Deployment note.** Once sign-in is switched on after a run with it off, a shared cache in front of the portal may keep
answering a studio address with the 404 for up to 60 seconds (`public, max-age=60`, the same as any unknown address).

## Testing

```bash
npm test --workspace packages/portal
```

- **The seed.** `pretest` builds `.fixtures/portal/` (git-ignored) from the public fixtures, through the data layer's
  own migration and lifecycle functions, with the studio's synthetic staff in `users.json` beside it
  (`test/support/staff.js`): about 10 s, once per run. Without the fixtures it says so and the HTTP tests skip; in CI
  (`CI` set and not `false`) it fails, since a skipped test looks exactly like a passing one.
- **Sign-in is on**, by the framework's local method for those synthetic staff, so every public page is tested as it
  is served beside the studio.
- **One server per test file**, in the test's process, on a copy of the seed (`test/support/server.js`): core allows
  one service instance per process, and `node --test` runs each file in its own.
- **No Redis.** The tests replace core's exported `cache.instance` with a stand-in written for the portal
  (`test/support/memory-cache.js`). Measured, the server asks it for `initialize` when it starts, `shutDown` when it
  stops and `isOperational` on `/health`, the local users as a document, and the sessions as hash fields and values
  that expire; anything else throws, naming itself. An anonymous visit to a public page touches none of it.
- **SQLite only.** The data layer is the one tested on both databases.

### Accessibility

`test/a11y.test.js` opens every kind of page in real Chromium, in both languages where it has two, and runs axe against
WCAG 2.1 A and AA (design record §8.5, EN 301 549). No rule is switched off and no element excluded: a violation is fixed
in the page or the stylesheet. Axe cannot assess keyboard order, focus visibility or what a screen reader says, so a
green run is no claim of WCAG 2.1 AA or EN 301 549 conformance. Install the browser once, then run the file alone or
with the rest:

```bash
npx playwright install chromium
node --test packages/portal/test/a11y.test.js
```

Without Chromium the test skips with a note; in CI (`CI` set and not `false`) it fails, as a missing seed does. CI
installs it with `npx playwright install --with-deps chromium`. Run alone, the file takes about three minutes (3 min
14 s measured in plan 9b: 107 s for the public pages, 82 s for the staff screens).

`test/script.test.js` drives the portal's one script in the same Chromium, under the same rule when it is missing. It
covers the "copy link" button, with and without a clipboard, and the button that copies an XSD or a sample's text.

`test/samples.test.js` validates every sample of e-Prescription 1.5.1, as served, against the XSD served beside it, in
xmllint compiled to WebAssembly (`xmllint-wasm`). Only the empty signature is refused, by xmldsig itself.

## Schemas and downloads

A module version's generated files (plan 8b; design record §4.10, §7.7, §7.9) are made the first time they are asked for,
kept by content hash, and never change. A number's address serves the file; a stage's redirects to it.

| Address | What |
|---|---|
| `/{lang}/schemas` | Every module's set, by stage, after the notice that `/api/v1/` is obsolete |
| `/{lang}/schemas/{spec}/{at}` | One version's set: each message's XSD and sample, the zip, the model and xmldsig |
| `/{lang}/specs/{spec}/{at}/{code}/sample` · `/xsd` | A message's Sample message and XSD tabs |
| `/schemas/{spec}/{number}/NHIS-{code}.xsd` | A message's XSD, inline |
| `/schemas/{stage}/NHIS-{code}.xsd` | 302 to the XSD of the one module whose version at that stage has the message |
| `/schemas/…/xmldsig-core-schema.xsd` | W3C's xmldsig, which every XSD imports, at every set's address and every stage's |
| `/downloads/specs/{spec}/{number}.zip` · `.json` | Everything of the version in one zip; its model (`nhis-module/1`) |
| `/downloads/specs/{spec}/{number}/{code}.xml` | A message's synthetic sample |
| `/downloads/specs/{spec}/{stage}.zip` · `.json` · `/{stage}/{code}.xml` | 302 to the fixed file |

A withdrawn message has no XSD and no sample; a retired version's files answer 410, as plan 8a's downloads do.

## Guides, FAQ, status and search

Plan 8c (design record §3.4, §3.5, §8.1, §8.2, §8.7).

| Address | What |
|---|---|
| `/{lang}/guides` · `/{lang}/guides/{slug}` | The guides in `content/`, each with its contents, sources, licence, and its notice when written with the help of artificial intelligence |
| `/{lang}/faq` | The questions in `content/`, by category, each at its own anchor |
| `/{lang}/status` · `/{lang}/status/feed.atom` | Each environment's state, the maintenance planned, the latest updates; their feed |
| `/{lang}/search?q=…` | Everything above and every published specification's messages, elements, conditions, rules, lists and errors |

- **The content is read once, at start.** `content/content.yml` names every file; nothing else in the folder is read
  (see [`content/README.md`](../../content/README.md)). A file the portal cannot read stops the start, with every
  problem named. A file whose first line is not exactly `---` is refused before it is parsed: web-content's front-matter
  parser runs a `---js` block as code (measured).
- **The status** is in the database, set on the studio's Environment status screen, or with `hdp-status` (the repository's README), which stays for scripts. With
  nothing set, an environment is "not reported", never shown as working. Who made a change is kept for staff and never
  shown. Run the migrations (`hdp-migrate`, or `hdp-status` itself) on a database made before plan 8c.
- **The search index** belongs to each server instance and lives in memory. It is built on the first search and again
  on the first search after the published set changes, which a fingerprint of each testing and production version's
  stage and ID tells: a promotion keeps a version's ID, so the stage has to be in it. On the seed it takes about 0.7 s, and a query about 5 ms. It reads testing and production only: previous
  production expires by date with nothing to rebuild the index then, and a list's entries are searched on its own page.

## Fonts

Sofia Sans (400, 600, 700) and Sofia Sans Extra Condensed (700), Cyrillic and Latin, are copied from the pinned
`@fontsource` packages, with their OFL-1.1 licences, into `public/fonts/sofia-sans-5.3.0/`, and committed:

```bash
npm run fonts --workspace packages/portal
```

The framework serves everything under `/static/fonts/` as `immutable` (its `staticCache.immutablePaths` default,
`/fonts/`, is matched against the path under the static folder — measured), so a file there must never change: a new
version of the fonts goes into a new directory.

## Caching

| Response | `Cache-Control` |
|---|---|
| A retired version's 410, its downloads' too | `public, max-age=86400` |
| Home, indexes, stage pages, pages at a fixed address (`…/1.5.1/…`: they link each list as it is now), errors, changes, comparison, feeds, guides, FAQ, status, search, 404, redirects | `public, max-age=60` |
| A fixed download: a code list's JSON or CSV; a module version's XSD, sample, model or zip; xmldsig | `public, max-age=31536000, immutable` |
| The stylesheet and the script at their hashed address, the fonts | `public, max-age=31536000, immutable` |
| A failure (500) | `no-store` |
