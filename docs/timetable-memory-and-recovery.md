The checker now supports lossless compressed comparison evidence and stops immediately when its database connection becomes unusable. The job still discovers and downloads timetables, parses the same canonical content, stages changes for the same review/publication policy, runs GABS automation and prepares the weekly audit. No timetable cells, captured PDFs, review details or genuine changes are discarded.

Implemented and validated locally on 3 December 2026. **Production has not been changed:** no deploy, cron trigger, publication, database resizing or cleanup/finalization of run 109. Compressed writers default to **off** pending the schema-and-reader rollout below. Render's original SIGKILL remains unexplained; the [investigation](postgres-run109-investigation-2026-12-02.md) distinguishes measured memory pressure from proof of a Render OOM.

`comparison_storage.py` incrementally encodes the existing full comparison into a gzip archive, retaining cell references instead of constructing expanded descriptions for every changed/added/removed cell. `comparison` JSONB holds decision counts, flags and structural-change booleans; `comparison_gzip` BYTEA holds the exhaustive evidence. Source and GABS section versions use the same format. The archive write, version write, pending pointer and source event share the original staging transaction. Events retain a compact comparison summary and reference the version with full evidence. Existing versions remain readable and are not backfilled.

The authenticated source and section comparison URLs keep their complete JSON response contracts. They read legacy JSON when there is no archive and stream decompression when an archive exists. Routine queues, change decisions, automatic approvals, audit and passenger status use their existing summary/extraction data. Corrupt archives fail the response instead of silently substituting incomplete detail. Switching writers off clears an obsolete archive if an existing version is restaged.

The parsers release each PDF page's extraction cache before processing the next page. Canonical hashing encodes incrementally with identical JSON settings. The checker releases the previous route's PDF/extraction references before the next route and matching-version lookups no longer load unused large payloads. Full canonical extraction and the captured PDF remain stored unchanged. These changes reduce allocations; they impose no route cutoff or silent truncation.

Connection loss, shutdown SQLSTATEs and database resource exhaustion stop the run before more source registrations, requests, missing-source processing, automation or audit. Ordinary parse/HTTP/data failures retain their existing handling. Transaction cleanup preserves the original exception even if rollback fails. A lost commit acknowledgement is recorded as uncertain: it is never assumed to mean rollback.

The failure finalizer uses a fresh connection with up to three attempts, 1/2-second backoff, 3-second connection/statement timeouts, a 2-second lock timeout and a 30-second retry deadline. It updates only a still-running row, saves known counts and source/stage context, logs secondary failures separately and re-raises the original failure. It never resumes the interrupted crawl. If finalization cannot reach the database, the next scheduled checker reconciles managed abandoned runs after acquiring a session advisory lock. Committed results supply lower-bound counts, with incomplete counts and commit uncertainty explicitly recorded. A concurrent checker skips its run while the lock is owned.

Existing runs default to `recovery_managed=false`; the reconciler deliberately leaves them alone, including run 109. New runs use the ownership protocol. Replays start a new run and rely on the existing per-source lock and unique PDF/parser/import identity to reuse committed versions. Check-result rows remain append-only; there is no same-run replay or retry loop that would append duplicate results.

Measured validation uses the already saved PDFs and approved/quarantined baselines; it makes no HTTP requests. Detailed, non-sensitive numbers and hashes are in [the validation artifact](timetable-memory-validation-2026-12-03.json).

| 214A measurement | Original implementation | Compressed implementation |
|---|---:|---:|
| Full comparison evidence, uncompressed | 9,394,678 bytes | 9,394,678 bytes, identical parsed JSON |
| Comparison JSONB input | 9,394,678 bytes | 482 bytes |
| Compressed evidence | — | 336,639 bytes |
| Adapted version INSERT | 14,122,491 bytes | 4,728,295 bytes, plus separate archive UPDATE in same transaction |
| Python comparison allocation peak | 34,232,006 bytes | 7,754,582 bytes (77% lower) |
| Quiet 256 MiB Postgres, 214A alone | 256 MiB peak | 143.3–144.6 MiB peak |
| Quiet 256 MiB Postgres, preceding 12 then 214A | 256 MiB peak | 175.2–177.4 MiB peak |
| Artificial pressure, alone/after prefix | 6/6 OOM failures | 6/6 successes; zero OOM kills |

All 15 new capped-container trials passed: three repetitions each of controls 103+104, 214A alone, the preceding 12 then 214A, and both 214A scenarios with artificial concurrent pressure. The complete 214A staging transaction took approximately 490–595 ms; the version INSERT took approximately 73–92 ms. The archive adds compression work and an UPDATE, so the INSERT timing alone is not total job latency.

All 42 saved MyCiTi PDFs produced exactly the same canonical objects and hashes. All 13 historical comparisons reconstructed the same full evidence. 214A still has 922 trips, 24,894 cells and 15,739 scheduled cells. Its PDF hash remains `f83386edd7dd749e9f9002f32137d0685c11e864885fdfa74d8a5f465cd75d98`; its canonical hash remains `8189d4b2df58ab3afa965afcf64232da9f020536c853d35ec864afbcd9f55f64`.

The six artificial-pressure successes still reached the 256 MiB cap and incurred reclaim events. They demonstrate improvement for the tested load, not a guarantee under arbitrary concurrency. Local Linux Postgres is 18.3 on ARM64 with a hard memory/swap cap and relevant Render settings. It has seeded relevant history, not Render's full database, host, caches or concurrent traffic. Python is local 3.14.7, versus the configured 3.13.5; pinned parser dependencies and canonical outputs match. Render's sampled memory still cannot establish its original kill cause.

Regression coverage includes:

- Full evidence/summary equivalence, renamed routes, added/removed stops, parse-failure baselines, unchanged content, repository decision overrides, Unicode hash parity and a 6,000-cell comparison bound.
- Real database disconnects before INSERT, after INSERT before commit, and after successful commit with acknowledgement loss; immediate abort, fresh finalization, preserved primary error, unchanged prior results, atomic rollback and version reuse on a new run.
- Bounded failed reconnection, terminal-run guards, exclusive checker ownership, managed-run count reconstruction and protection of legacy run 109.
- Full source/section evidence endpoints for both storage formats, corrupt archives, GABS section replay, page-cache release on success/failure, GABS publication/automation/audit behavior and the publication queue migration.

The full Python run passed 126 tests; the added cache/section tests and related compressed-path suite subsequently passed 59 tests, giving 128 distinct Python tests validated. JavaScript passed 139 tests in the standard run, followed by all six optional publication integration tests against disposable Postgres. Three unrelated optional status/pool database tests were not run.

To reproduce with the retained local inputs:

```sh
# Requires saved inputs in /private/tmp/fika-myciti-replay-2026-12-02
# and /private/tmp/fika-run109-investigation. Does not fetch missing inputs.
.venv/bin/python scripts/verify_timetable_memory.py --offline-only
# Requires the already downloaded postgres:18.3-bookworm Docker image.
# Creates/stops uniquely named local 256 MiB containers, bound to loopback.
.venv/bin/python scripts/verify_timetable_memory.py

# Against an explicitly disposable database, using a separate schema per test:
FIKA_SECTION_TEST_DSN='host=/private/tmp/fika-run109-investigation port=55439 dbname=postgres' \
  .venv/bin/python -m unittest discover -s tests_python -q
FIKA_SECTION_TEST_DSN='host=/private/tmp/fika-run109-investigation port=55439 dbname=postgres' \
  TIMETABLE_COMPRESSED_COMPARISONS=1 \
  .venv/bin/python -m unittest tests_python.test_checker_database tests_python.test_sections_integration -q
npm test
PGPORT=55439 FIKA_PUBLICATION_TEST_DATABASE=postgres \
  FIKA_PUBLICATION_TEST_HOST=/private/tmp/fika-run109-investigation \
  node --test test/publicationWorkflowIntegration.test.js
```

The offline harness requires comparison allocation below half the original path, a 214A summary below 4 KiB and archive below 512 KiB, exact content parity, no OOM kill and quiet 214A database peaks below 224 MiB. These are regression thresholds, not input truncation limits. New raw replay results are saved separately in `/private/tmp/fika-memory-implementation`; original investigation results are retained. Test containers are stopped and retained for inspection.

Rollout is intentionally separate from this implementation:

1. Apply the additive migration with the existing `npm run migrate:timetables` deployment step. It adds nullable archive columns and `recovery_managed=false`, and raises `timetable_publication` schema readiness to 2. It does not alter any run's status or rewrite historical comparisons.
2. Deploy compatible web readers and checker/worker code with `TIMETABLE_COMPRESSED_COMPARISONS=0` (the default). New code requires schema version 2. Confirm all readers support both representations and any older checker execution has ended before enabling new writers.
3. Set `TIMETABLE_COMPRESSED_COMPARISONS=1` for the cron and any explicitly used reparse process. Allow the next scheduled run; no immediate production replay is required. Review `source_staged` transaction durations and `comparison_stored` summary/detail/archive sizes, plus DB memory/recovery logs. `comparison_stored` is logged inside the transaction; only successful `source_staged` records establish that staging returned after commit.
4. If rollback is needed, turn writers off while retaining compatible readers and the additive schema. Already archived versions still require these readers. Do not roll readers back to archive-unaware code or erase archives. Failed runs are terminal and their evidence remains; the next scheduled run starts afresh.
