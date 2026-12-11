# FikaApp 🚌

**FikaApp** is a simple, user-friendly transit timetable viewer built with **JavaScript**. It aims to make accessing and understanding public transport schedules—like those of MyCiTi Bus and Golden Arrow—much 
easier than downloading static PDFs from transit websites.

## 🚀 Features

- 🔍 **Searchable Timetables**: Quickly search for a specific route’s schedule.
- 🔁 **Route Directions**: Switch direction or service day while keeping route search within reach.
- 🕒 **Compact Trip Lists**: Compare departure, arrival and duration, then choose **Show stops** for the full stop timeline and operating days.
- 📍 **Boarding Stops**: Find departures from an intermediate stop without losing the full journey for context.
- 🧭 **Cleaner UI**: No more sifting through PDF documents—FikaApp presents the data in a clean and readable format.
- 📱 **Saved Offline Timetables**: Pin timetable data in the browser and reopen it from one offline-ready hub.
- 🚌 **Current Support**: Displays **MyCiTi** and **Golden Arrow** timetables.
- 🛠️ **Coming Soon**: Integration of train schedules.

## 🛠 Tech Stack

- React/JavaScript
- HTML & CSS

## 📦 Future Plans

- Add support for train timetables.
- Mobile-first UX enhancements.

## Preview 
[Watch the demo](https://youtu.be/RCbFUW39EwI)

## Search-friendly timetable URLs

Public timetable pages use the route's stable agency and operator code:

```text
/timetables/golden-arrow/route-0004-atlantis-cape-town
/timetables/myciti/route-214a-parklands-table-view
```

Numeric database IDs remain internal to `/schedule_times/:id` and `/api/v2/schedule_times/:id`. Historic numeric page URLs are stored in `route_url_aliases` and redirect with HTTP 301. Timetable replacement imports preserve these aliases before deleting routes.

## Saved timetables and offline access

Timetables pinned with **Save offline** appear at `/saved-timetables`. Saved route metadata and timetable payloads remain in that browser's IndexedDB; they are not attached to an account or synced between devices. The production service worker caches only the application shell and static assets so the saved hub and cached timetable URLs can cold-start without a network connection. API timetable payloads are not stored in Cache Storage.

Offline access requires at least one successful online visit on the browser. Removing a timetable from the saved hub unpins it but leaves the normal short-lived recent-view cache behavior intact.

Route discovery defaults to all operators, with 24 compact route tiles and **Show more routes** adding another 24. Timetables default to today's weekday in Africa/Johannesburg; Public Holiday remains an explicit selection. Trip rows start collapsed and support keyboard expansion and independent comparison. Boarding-stop names are merged across service patterns, and only published endpoint times are used for durations. Overnight times show their day offset, while untimed via points do not imply boarding availability.

Status notices are cached separately from timetable times and identified as last-known information when offline or refresh fails. Online pages check notices every five minutes and refresh the displayed route's times before accepting the new notice state; reconnecting also refreshes both. Pending notices clear when the relevant changed revision has been published, but an expiry warning remains if the published evidence still has an elapsed end date. No warning is not a guarantee of current operator service: unknown validity dates and failed source checks do not establish expiry. Operator links open the current timetable catalogue rather than a captured PDF URL that the operator may have removed. Existing saved timetable records and timetable API formats remain compatible.

The status endpoint scopes section/document evidence to the versions referenced by live trips, reuses those references instead of scanning all trips again, and materializes the document set before expanding JSON. A `timetable_status_unavailable` log includes `query` (`published`, `sections`, or `legacy`) and `queryDurationMs` to identify any remaining production timeout without increasing the five-second statement limit.

## Timetable source verification

The maintained verification implementation lives in `timetable_verification/`. It keeps the operator-specific PDF layouts behind `MyCitiAdapter` and `GabsAdapter`, while sharing HTTP pacing, SHA-256 fingerprinting, canonical data, comparisons, PostgreSQL persistence, and audit planning. This keeps Python - the language already used by the original scrapers and extractors - without turning the two very different PDF formats into one large parser class.

The daily workflow stages evidence first and applies the Golden Arrow safe-update policy before building the audit queue:

1. Crawl each official catalogue once, sequentially, with an identifying user agent, at least 1.5 seconds plus jitter between requests to the same host, bounded retries, and `Retry-After` support.
2. Download every PDF even when its filename is unchanged and calculate SHA-256 over the actual bytes.
3. Parse to deterministic canonical JSON and calculate a second content hash. Parser failures and zero-timetable PDFs are quarantined with the captured PDF; they cannot be published.
4. Store the registry, immutable PDF evidence, extraction, departure-count/time diff, check result, and dated event in PostgreSQL. A changed version becomes `changed_review_required`. Python staging never writes passenger-facing timetable rows; the shared Node policy can publish eligible GABS changes after the catalogue has been checked.
5. Review the exact captured PDF and comparison at `/admin/timetable-reliability`. **Compare current and new side by side** shows the live timetable next to the incoming one for one direction and service day at a time. Each Golden Arrow service day is compared with the copy the review decision uses, from whichever catalogue PDF supplies it: the one passengers see, or an approval waiting for its effective date, labelled Scheduled. Each side names its catalogue PDF. Changes are shown with retimed, added and removed trips and stops highlighted; trips are aligned by content, so one inserted trip does not mark every later trip as changed. **Source PDFs** shows both captured PDFs side by side. **Compare each service day with its preferred copy** compares one catalogue PDF's copy, service day by service day, with the copy that day publishes from once pending revisions are approved, so a holiday-only PDF is only ever the preferred copy for public holidays. Comparisons load on demand, one at a time, and show only trips with differences unless all trips are requested or stops were added or removed. GABS review is grouped by route and timetable direction; identical PDF copies share one decision. Decisions are queued without leaving the page. Unchanged re-captures matching the filters, MyCiTi sources and Golden Arrow timetables that wait while `GABS_AUTO_APPROVE=0`, can be approved together across all pages; they publish in batches of 25 that each commit on their own, and if a batch fails the page reports how many were published and why the rest were not. Manual and automatic publication use the same transaction lock and clear affected caches. Withdrawal is explicit and attributable.
6. Build one stratified human audit queue per week, targeting 200 departure cells and enforcing at least 100. The queue covers both operators, direction ordinals, service days, first and last departures, and footnoted trips when those categories are available.

Golden Arrow regular and public-holiday PDFs can describe the same directions, and the catalogue can list a separate holiday-only PDF under the same timetable number. The checker downloads both every day: a holiday PDF (`…_PH_<date>_<number>.pdf`) is its own catalogue document, keyed `<number>-PH`, whose sections join the same timetable numbers. Holiday PDFs are listed only around public holidays, so once unlisted they are not reported missing, do not count towards catalogue coverage, and do not block automatic updates; their approved holiday service stays published. Publication therefore composes independent `weekday`, `saturday`, `sunday`, and `public_holiday` families per timetable number with trip-level source/version provenance. A new revision replaces only the families it prints: a holiday-only PDF adds or replaces public-holiday service, and a regular PDF that omits holidays keeps the approved holiday service. Older approved revisions stay approved while they still supply a family; reviews and comparisons show only the families a revision would change. A later withdrawal restores the next-newest approved contribution for that family.

### Accuracy claim

**Source accuracy** means Fika displays the timetable published in the cited operator PDF. The registry, review history, and weekly count are evidence for that claim, for example: `198 of 200 sampled departures matched the cited operator PDF.`

**Operational punctuality** means the bus actually arrives at that time. Fika does not currently measure live vehicle operations and does not claim to prove punctuality.

### Local verification

Python and dependency versions are pinned in `.python-version` and `requirements.txt`.

```bash
python -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m unittest discover -s tests_python -v
```

Exercise a small live source sample without database writes:

```bash
.venv/bin/python -m timetable_verification.check_sources \
  --dry-run --operator myciti --limit 1
```

Run the real checker only against the intended database:

```bash
DATABASE_URL='postgresql://...' \
  .venv/bin/python -m timetable_verification.check_sources
```

Parser revisions are operator-specific: MyCiTi uses `PARSER_VERSION` and Golden Arrow uses `GABS_PARSER_VERSION` in `timetable_verification/__init__.py`. Bump only the parser whose output semantics changed. The checker records an exact-PDF reparse that produces identical canonical content as unchanged; only a changed canonical extraction is staged for review. Canonical publication changes still require an `IMPORT_VERSION` bump.

If an operator regenerates a PDF so its byte-level SHA-256 changes but its full canonical timetable content does not, the checker keeps the new PDF as evidence and leaves the already-published timetable verified; no approval or republishing is required. Zero changed/added/removed departure cells alone are not treated as equivalence because route metadata, stops, service days, or footnotes may still have changed.

### Render and review runbook

`render.yaml` defines `fika-timetable-source-daily` at `01:17 UTC` (`03:17` in Johannesburg). It is a separate native Python cron from the Node web service and weekly Search Console job. Render cron files are ephemeral, so raw versioned PDFs and evidence are stored in PostgreSQL rather than on the cron filesystem.

Set these values:

- Daily cron: `DATABASE_URL`.
- Web service: `DATABASE_URL`, `TIMETABLE_ADMIN_USERNAME`, and `TIMETABLE_ADMIN_PASSWORD`. If the timetable credentials are absent, the existing `SEO_REPORT_USERNAME` and `SEO_REPORT_PASSWORD` are used.
- Optional pacing controls: `TIMETABLE_REQUEST_INTERVAL_SECONDS` (never below 1.5), `TIMETABLE_REQUEST_JITTER_SECONDS`, `TIMETABLE_HTTP_RETRIES`, and `TIMETABLE_HTTP_TIMEOUT_SECONDS`.
- Optional audit target: `TIMETABLE_AUDIT_SAMPLE_SIZE` (default 200; never below 100).

The checker exits **0** only for `succeeded`; both `partial_failure` and `failed`
exit **1**. Successfully downloaded PDFs remain saved even if another source
fails. The failure count includes download/processing errors, PDFs with failed
sections (once per PDF), missing catalogue sources, and automatic-review errors;
an audit-planning exception also fails the run. Duplicate-URL discovery warnings
and ordinary changes awaiting approval do not fail it. Missing sources and parser
errors can recur each day until resolved.

Cron output streams individual failures with the source key, URL, processing
stage, HTTP status where available, and actual parser error/pages. Compact
operator and final summaries omit the large duplicate-URL lists and per-timetable
review lists; the full evidence remains in PostgreSQL. `failure_counts` separates
source failures by stage; `sections_failed` counts individual section issues.

To recover errors from an existing run (including runs with truncated cron logs),
run this in the deployed service shell with `DATABASE_URL` already configured:

```bash
python -m timetable_verification.report_run
# Or inspect a particular saved check:
python -m timetable_verification.report_run --run-id 123
```

This uses a read-only database session, prints failures/missing sources, actual
GABS document errors and automatic-review failures, and makes no downloads or
publication changes. It defaults to the latest saved run and exits 0 when the
report succeeds, regardless of that historical run's status.

Operational steps:

1. Inspect a non-successful daily run and every `changed_review_required` or missing source in the private review page.
2. Compare the stored PDF, route/directions, service-day coverage, effective dates, departure counts, changed times, stops, and footnotes. A review note is optional for approvals; a withdrawal must record its evidence.
3. Do not approve a parser-failure candidate. Fix the parser, bump its version, run the checker again, and review the new extraction.
4. Complete every weekly audit sample in the private page. The diagnostic `/api/reliability` endpoint exposes the exact match count after review; any mismatch marks its sources for review.
5. Treat diagnostic reliability warnings as evidence gaps. A failed/old daily check, an audit older than ten days, or a timetable publication newer than the audit makes the diagnostic evidence non-current. These conditions alone do not mark passenger timetables expired.

### Passenger timetable notices

`GET /api/timetable-status` provides a compact, read-only status response independently of precomputed timetable payloads. Its `checked_at` timestamp accompanies route identity (`agency`, `code`, `route_id`) and direction contributions (`id`, `name`, `service_days`, `effective_date`, `valid_until`, `expired`, `pending`, `pending_effective_date`, `scheduled_effective_date`, `official_source_url`, `pending_source_url`). A direction can have several contributions when weekday, weekend or holiday evidence differs. HTTP caching is limited to five minutes with mandatory revalidation; unavailable schema or database evidence returns 503 without blocking timetable access.

The web server shares one status refresh across concurrent requests and caches successful results for at most five minutes, ending at Johannesburg midnight when earlier. HTTP max-age deducts the time already spent in that cache. Failed refreshes return a non-cached 503 and wait five seconds before retrying; expired results are not served. Status reads use a separate single-connection pool (`application_name=fika-timetable-status`), execute sequentially, and have a five-second PostgreSQL statement limit plus a seven-second client read limit. JIT is disabled for these JSON status queries to avoid compilation driven by inflated planner estimates. This adds at most one connection beyond `PG_POOL_MAX`; the main pool and publication jobs retain their existing limits.

Web and startup-cache pools handle idle disconnects and emit compact `database_pool_error` logs instead of terminating Node. Status failures emit `timetable_status_unavailable` with duration and pool counts. If disconnects continue after deployment, correlate these events with Render's PostgreSQL restart/resource metrics; an application log alone cannot identify why the database closed the socket.

Run `npm test` for the pool recovery and status concurrency/cache regressions. To also exercise actual PostgreSQL disconnect/reconnect, statement cancellation, and status SQL, run `FIKA_STATUS_TEST_DATABASE=fika FIKA_STATUS_TEST_HOST=/tmp node --test test/databasePoolIntegration.test.js test/timetableStatusIntegration.test.js` against a local database. SQL fixtures use temporary tables in a rolled-back transaction; the disconnect test terminates only its own test connection.

Expiry comes only from a valid Golden Arrow `_from_YYYYMMDD_to_YYYYMMDD_NNNNNN.pdf` filename on the exact published source, matching the numbered direction. Missing, invalid, sentinel `99999999`, and other-section dates remain unknown. Expiry begins after the end date in Johannesburg and does not remove trips. Pending notices use relevant changed source revisions and the existing competing-source publication priorities; failed downloads and redundant PDF copies alone do not create a notice. Future proposed effective dates are informational until publication.

When a reviewer has approved a Golden Arrow revision that takes effect later, each service family it replaces reports `scheduled_effective_date` and a `valid_until` of the day before (or the filename end date when that is earlier). The passenger notice reads "This timetable expires on <date>, when the new timetable takes effect." Families the new revision does not print, such as Saturday service missing from a weekday-only PDF, get no notice. From the effective date the scheduled revision no longer counts, so a status read before the worker publishes it shows no expiry.

The former `/data-reliability` page redirects permanently to `/`. Source diagnostics, review, audits, approvals, withdrawals and automatic publication policy remain available through the existing API and private admin console.

The original sibling scripts are useful historical references, but they sit outside this Git/Render service root and skip already named files. Do not schedule `refresh_fika_timetables.sh`: it deletes production schedules before reimporting and bypasses the review gate. The package and approval workflow above are the maintained path.

## GA4 analytics

Set `GA4_MEASUREMENT_ID` on the production web service to a valid GA4 web-stream ID such as `G-ABC123`. The server injects the ID at runtime; if it is absent or invalid, analytics remains disabled. Local Vite development can optionally use `REACT_APP_GA4_MEASUREMENT_ID`.

When configured, GA4 loads automatically and uses its first-party `_ga` cookie to distinguish browsers and sessions. An informational analytics notice links to the privacy policy and remembers when it has been dismissed in that browser. Fika's privacy policy discloses this processing and its legitimate-interest basis. Advertising storage, Google Signals, and ad personalization remain disabled. Fika sends route codes and controlled interaction categories, but never raw search text, stop names, timetable contents, contact details, URL query strings, or raw errors.

Configure the GA4 property as follows:

- Disable Enhanced Measurement's browser-history page changes because Fika sends explicit SPA page views.
- Disable Enhanced Measurement's automatic site search so `q` parameters are never collected as search terms.
- Register event dimensions for `agency`, `route_code`, `search_location`, `selection_source`, `query_length_bucket`, `data_source`, `online_state`, `saved_state`, `direction`, `service_day`, and `failure_type`.
- Register numeric event metrics for `result_count` and `saved_count`.
- Mark `timetable_viewed` as a key event, use 14-month event-data retention, and leave Google Signals and ad personalization disabled.
- Verify single page views and custom events in Tag Assistant or DebugView before using the production stream for reporting.

To seed all known numeric URLs from the pre-replacement backup into a target database, run from the parent project directory:

```bash
.venv/bin/python seed_route_url_aliases.py \
  --backup backups/fika_20260802_before_gabs_v2_replace.dump \
  --database-url "$DATABASE_URL"
```

## Weekly Search Console import

The weekly job stores property totals separately from top query/page rows so reports do not mistake Search Console's omitted or anonymized queries for the property total. It re-pulls an overlapping 21-day finalized-data window, paginates at 25,000 rows, and checks impression-bearing URLs using non-following HEAD requests.

Required secrets:

- `DATABASE_URL`: the Render Postgres internal connection URL for the cron job.
- `GSC_SERVICE_ACCOUNT_JSON`: the full service-account JSON (plain JSON or base64 encoded). Add its `client_email` to the exact `https://www.fika.net.za/` Search Console property with read access.
- `GSC_SITE_URL`: defaults to `https://www.fika.net.za/`.

The included `render.yaml` defines `fika-gsc-weekly` for Mondays at `04:00 UTC` (`06:00` in Johannesburg). Render prompts for both secrets when the Blueprint is first created. The same cron can also be created manually with build command `npm ci`, command `npm run sync:gsc`, and schedule `0 4 * * 1`.

Run the initial backfill after credentials are configured:

```bash
npm run backfill:gsc
```

To tie the first SEO deployment to the report while running a sync:

```bash
npm run sync:gsc -- --event="Stable route-code URLs and Search Console SEO rollout" --event-date=2026-08-02
```

The importer creates these tables idempotently: `gsc_daily_metrics`, `gsc_search_rows`, `gsc_sync_runs`, `gsc_seo_events`, and `gsc_url_checks`.

## Private search performance report

Set these secrets on the Render web service:

- `SEO_REPORT_USERNAME`
- `SEO_REPORT_PASSWORD`

Then open `/admin/search-performance`. The report uses HTTP Basic authentication and always returns `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`.

After the route URL deployment, submit `/sitemap.xml` in Search Console and inspect the Atlantis and Mamre hubs plus routes 234, 246, and Golden Arrow 0004. Avoid further title changes for 28 days unless correcting a defect.

### Daily trip views and independent GABS sections

The selected day filters individual trips, including trips whose weekly patterns overlap. Columns sort by the first scheduled stop in stop order, then trip ID. Each header shows the first listed time, final served stop and operating days; its dialog lists the served stops. `via` remains an untimed passage and `--` means the trip does not serve that stop. Existing v2 and offline payloads need no conversion.

GABS PDFs are document evidence, not publication units. `GabsAdapter.parse_document` returns `sections` (timetable number, physical PDF pages, canonical extraction/hash or local error), `issues` for uncertain document boundaries, and `complete`. Each canonical section contains one direction. Legends belong to that section and its continuation pages. `parse_pdf` remains a strict aggregate compatibility API; the daily checker and dry run use the section result. MyCiTi retains its route workflow and import version.

`fika-gabs-parser/2.0.0` and `fika-gabs-sections/2.0.0` introduce section staging. `timetable_sections` stores per-document section state, `timetable_section_versions` stores immutable content and review history, and `timetable_section_observations` links unchanged content to every captured PDF. An unchanged section in a regenerated PDF supplies additional evidence without publication or another content review. Identical copies in separate catalogue documents share one logical change alert; selecting a different publishing source remains explicit. Explicit withdrawal still requires fresh review on reappearance. An audit mismatch also requires fresh review even if the PDF is unchanged.

The admin page groups timetable directions under one route, with PDF copies and direct comparisons under expandable evidence. It prefers an own-route PDF, then the newest effective date. Equal-priority differences require an explicit revision choice. Source overrides apply only to that exact revision; replacement revisions require explicit manual selection. Small stored family fingerprints keep reliability lists from loading every stop-time extraction. Publication continues to compose weekday, Saturday, Sunday and public-holiday families independently. Source, document-version and section-version provenance are retained on trips and audit samples. Existing route names and URLs are preserved when a section is published.

The review page defaults to Needs review and shows 10 routes per page, with 25 and 50 available. Route rows retain sibling directions when search or filters match one direction. Automatically updated, Scheduled, Current and Withdrawn filters show other dispositions. Document failures appear separately; the source registry and existing MyCiTi actions remain available. Pagination and review actions preserve filters.

Rollout:

1. The trip display can ship independently of the section backend.
2. Deploy the additive schema and section-aware web/checker code together. Pause the old checker during the transition.
3. Backfill approved GABS evidence with `python -m timetable_verification.migrate_sections --database-url "$DATABASE_URL"`. This uses the publication lock, preserves trip/stop-time IDs and times, validates trip provenance, then enables section mode. It is idempotent; the new checker also performs it before downloads.
4. Reparse stored evidence with `python -m timetable_verification.reparse_sections`, then run `python -m timetable_verification.check_sources --operator gabs` for current downloads. Newly valid or changed sections enter independent review. In the supplied mixed example, 004901 can be approved without approving or modifying 005001.
5. Review document issues and section comparisons in `/admin/timetable-reliability`; check `/api/reliability` for document diagnostics and section summaries. Approvals and withdrawals invalidate affected timetable caches and open audits.

Recovery and rollback:

- Failed downloads or incomplete parsing do not imply section withdrawal. Absence from a completely parsed PDF flags review and retains published service. Reparse captured evidence after fixing the parser; never manually edit an approved extraction.
- To reverse a content choice, approve the reviewed replacement copy or withdraw that section copy; eligible approved contributions are restored. Conflicting fallback copies require explicit reviewer selection.
- For a code rollback, pause the checker and section approval actions and keep the additive tables/provenance intact. Passenger timetable payloads and saved copies remain compatible with the older UI. Do not re-enable whole-document GABS publishing after section approvals: its approved bundle no longer represents all published section revisions. Restore a coordinated database backup before reverting that publication workflow.
- Review events distinguish document checks, manual approval, automatic approval, timetable withdrawal/restoration and migration. Automatic publishing is disabled by default; no external alerts are sent.

Run regression tests with the pinned Python dependencies, `npm test`, and `CI=true npm test --prefix client -- --watchAll=false --runInBand`. For actual PostgreSQL/Node transaction coverage, set `FIKA_SECTION_TEST_DSN` to an isolated test database and run `python -m unittest tests_python.test_sections_integration -v`; tests create and remove unique schemas. The supplied PDFs are stored as base64 fixtures. The integration tests cover independent approval, conflicting sources, withdrawal fallback, stale revisions, unchanged PDF evidence, audit provenance and migration idempotence.

Reparse the latest captured PDFs without network access using `python -m timetable_verification.reparse_sections --source-key 004901` (omit the key for all captured GABS documents). This preserves the actual download timestamps and does not record a fresh catalogue check or publish any trips. It is useful when an official URL returns 404 after the evidence was captured.


### Golden Arrow safe updates and rollout

`lib/gabsTimetablePolicy.js` is the shared authority for review classifications. It compares the selected revisions with approved service-family winners, preserving trip counts, every ordered stop vector, operating days, scheduled/via/not-served patterns and annotations. Clock values and effective dates may change; time-driven column reordering is allowed. New timetables, added/removed trips, structural changes, missing/regressing dates, audit mismatches, uncertain evidence and equal-priority source conflicts require manual review. The existing own-route/newest-date priority applies; automation cannot replace a reviewer-selected exact revision.

The checker invokes `scripts/review-gabs-timetables.js` after all source staging and before weekly audit planning. Every relevant copy must have been observed successfully in that same recent check. Failed competing downloads block that timetable; failures in unrelated documents do not block eligible routes. A partial PDF with an identified valid section can still supply evidence when only a sibling section failed. Future updates remain pending and are re-evaluated on each check; current service stays live until the first eligible check on or after the section's effective date in Africa/Johannesburg.

Reviewers can approve a revision before its effective date. It is recorded as approved with `publish_on` set to that date and no `published_at`, while the current revision stays approved and live. On the effective date (Africa/Johannesburg) the publication worker publishes it, replacing only the service families it prints, and supersedes whatever it no longer needs. The worker checks every minute and catches up on dates it missed while stopped. As a fallback, the daily source check runs the same publisher (`node scripts/review-gabs-timetables.js --publish-scheduled`) before automatic reviews, whatever `GABS_AUTO_APPROVE` is set to and even when catalogue discovery fails, so an approval goes live by about 03:17 if the worker is down. Its run summary lists what it published, and a failure marks the run as needing attention. Until then the review page lists the timetable as Scheduled with its publication date, later revisions are compared with the approved one, and a newer revision approved for an earlier date replaces it. Withdrawal cancels it with the rest of the timetable. Automatic updates still wait for the first check on or after their date. MyCiTi PDFs carry no effective dates, so their approvals always publish immediately.

`GABS_AUTO_APPROVE=0` (default) records classifications without publishing. `GABS_AUTO_APPROVE=1` enables eligible publication. Set it back to `0` to stop automation while retaining staging, classifications and manual review. Check-run summaries record safe updates, unchanged timetables, scheduled updates, manual reviews and failures. Automatically approved revisions record `approval_method`, actor, baseline, chosen revision IDs and policy version without advancing `last_manually_verified_on`. Identical evidence avoids rewriting trips or invalidating audits.

The new authenticated actions are `POST /admin/timetable-reliability/timetables/:number/approve` and `/withdraw`. Forms contain a signed snapshot covering all current copies, baselines and holds, and stale decisions fail without publication. Approval applies the chosen revision and all identical pending copies in one transaction. Explicit source selection replaces the earlier exact-revision override. **Withdraw timetable across all PDFs** removes that direction's service and creates a persistent hold covering future copies; sibling directions remain live. After a fresh capture, use **Restore timetable and publish** to lift the hold manually. Legacy per-copy endpoints cannot bypass a timetable hold.

Dates are section-specific. A catalogue entry's date is taken only from the section with that catalogue's timetable number. An absent or undated section has an unknown date; another direction's newer date is never substituted.

Deploy the additive schema, web code and cron build together with `GABS_AUTO_APPROVE=0`. The cron build now installs both pinned Python dependencies and backend npm dependencies. Rebuild compact fingerprints and catalogue-date summaries from stored evidence:

```bash
node scripts/review-gabs-timetables.js --rebuild
```

Run the daily source checker, then preview the latest check's decisions using its reported run ID (the check must be less than 36 hours old and have complete GABS catalogue discovery):

```bash
node scripts/review-gabs-timetables.js --run-id=123 --dry-run
```

This preview does not publish or write classifications. The disabled daily job uses `--record-only` to persist classifications and rebuild summaries. After checking the results, enable `GABS_AUTO_APPROVE=1` in the cron environment; its next successful check also evaluates the existing backlog. Initial timetables still require an approved baseline. Reparse-only tools remain staging-only. Passenger APIs are unchanged; `/api/reliability` adds review disposition, reasons, approval method and automatic-review counts.

Validate with `npm test`, `CI=true npm test --prefix client -- --watchAll=false --runInBand`, and `python -m unittest discover -s tests_python -v`. Set `FIKA_SECTION_TEST_DSN` to an **isolated test database** to include PostgreSQL transaction, duplicate-copy, date, hold, retry, rollback, cache and audit-provenance coverage. The tests create and remove unique schemas.

## Background timetable publication

Manual approval and withdrawal now save a durable job and redirect immediately to
`/admin/timetable-reliability/jobs/:id`. The status page refreshes while queued or
running and shows success or a reviewable failure. Recent requests remain linked
from the review page. Duplicate submissions of the same decision share a job.

The separate Node worker revalidates the signed snapshot or exact revision when
it executes. Publication and successful job completion commit in one transaction.
A failed job rolls back all its timetable writes; a disconnected worker leaves a
recoverable job. A PostgreSQL session lock prevents two workers executing the
same job, and success is never replayed. Lock timeouts/deadlocks receive up to
three attempts with a ten-second delay; a failed request can be submitted again
after reviewing the current evidence. Notes and reviewer identity are preserved.
The worker also publishes Golden Arrow revisions approved in advance once their
effective date arrives; each timetable number commits on its own and records a
`timetable_scheduled_published` event.

Deployment order:

1. Run `npm run migrate:timetables` against the shared application database before
   deploying the new web/checker code. This is the only normal deployment step
   that runs timetable DDL. It fails after three seconds of lock contention;
   retry in a quieter period instead of holding up passenger queries.
2. Deploy the `fika-timetable-publication` background worker from `render.yaml`,
   with the same `DATABASE_URL` as the web service. Its start command is
   `npm run worker:timetables`; its pre-deploy command also applies the idempotent
   migration. A separate running worker service is required for queued jobs and
   cache refreshes to complete.
3. Deploy the web service and daily checker. `npm start` now starts the server
   without rebuilding the entire API cache. Existing web services managed outside
   this Blueprint should also use `npm run migrate:timetables` as their pre-deploy
   command. The web server and checker verify the schema version without running
   DDL in requests or daily checks.
4. Submit one reviewed timetable and follow its status link. Check that passenger
   timetable endpoints remain responsive, then compare the published timetable
   and PDF evidence. No production approval is performed by deployment itself.

For local development, run the migration once, then `npm run dev` and
`npm run worker:timetables` in separate terminals. `--once` runs a worker pass:
`npm run worker:timetables -- --once`. An unavailable worker leaves jobs queued
and existing passenger timetables live; start/restart the worker to resume.

The web process reserves two connections for reviews/jobs, separate from
`PG_POOL_MAX` passenger connections and the existing one-connection status pool.
Each worker uses one connection. Account for these connections across all web and
worker instances. Cron keeps its own connection budget. Review SQL and worker
SQL disable JIT; worker lock waits and statements are bounded. Moving work out of
the web process does not remove database CPU/I/O contention, so monitor both.

Trips and stop times are inserted in batches of at most 200 trips. Stop IDs are
resolved together and returned trip IDs are matched by canonical ordinal, never
by database return order. Existing route identity, service-family composition,
provenance, holds, source preferences, audit invalidation and atomicity remain.

Publication invalidates only the affected API cache entries and the shared route
list, and writes durable cache-refresh requests in the same transaction. The
worker alternates publication with one cache refresh to avoid starving either.
Cache refresh takes the publication lock before reading and holds it until the
new payloads and queue removal commit. A newer publication therefore cannot be
overwritten by an older cache rebuild. Compression is asynchronous. A failed
cache refresh remains queued and retries after 30 seconds; live API queries serve
current committed data during a cache miss. The migration also queues historical
missing payloads. `npm run precompute:api-cache` remains an optional repair tool
and now releases the publication lock between routes.

The source registry filters/counts/pages in SQL. Golden Arrow policy filtering
uses compact metadata for all copies, then fetches detailed evidence only for
the visible routes, keeping sibling directions together. It no longer expands
every catalogue PDF's extraction just to obtain its effective date. Missing
policy summaries are conservatively shown as needing review until prepared;
publication still performs full validation.

Diagnostic events:

- `publication_job_started` / `publication_job_finished`: job ID, attempts,
  queue wait and outcome.
- `publication_transaction`: connection wait, publication-lock wait, validation,
  SQL write, commit and total timings, plus query count. Transaction diagnostics
  go to stderr so cron JSON output remains machine-readable.
- `timetable_admin_request` / `timetable_admin_page_data`: request duration,
  waiting connection counts, and the number of detailed timetables loaded.
- `timetable_cache_refresh_failed`: affected route and database error code.

Validation commands (use an isolated database for the integration suites):

```bash
npm test
FIKA_PUBLICATION_TEST_DATABASE=fika_publication_perf_test \
  node --test test/publicationWorkflowIntegration.test.js
FIKA_SECTION_TEST_DSN='dbname=fika_publication_perf_test host=/tmp' \
  .venv/bin/python -m unittest tests_python.test_sections_integration -v
```

The integration tests create and remove unique schemas and cover restart
recovery, duplicate submissions, concurrent workers, public reads during work,
stale decisions, rollback, cache races, Golden Arrow snapshots and page scope.
