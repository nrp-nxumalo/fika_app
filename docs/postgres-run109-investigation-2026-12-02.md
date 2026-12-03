**214A is a reproducible large-memory workload, but it does not reliably crash an otherwise quiet 256 MiB Postgres instance. Run 109's actual kill mechanism remains unconfirmed.** Under controlled additional memory pressure, the same staging path does reliably provoke an OOM and database recovery. This supports memory/headroom as a concrete explanation worth addressing; it does not turn the Render SIGKILL into proven OOM evidence.

Investigation completed on 3 December 2026, for the 2 December incident at commit `1d458f10e2e18dd320bffa89683ee87f8b6c5227`. Production access was read-only. No deploy, cron trigger, publication, run finalization or cleanup was performed. This report records the original implementation and measurements before the subsequent [memory and recovery changes](timetable-memory-and-recovery.md). The replay scripts import the checked-out implementation; reproducing the original measurements requires the original commit in an isolated checkout, with the investigation scripts copied into it.

The saved PDF hashes for all 12 preceding routes match run 109's committed check results. Saved 214A PDF SHA-256 is `f83386edd7dd749e9f9002f32137d0685c11e864885fdfa74d8a5f465cd75d98`; its newly parsed canonical hash is `8189d4b2df58ab3afa965afcf64232da9f020536c853d35ec864afbcd9f55f64`. Both match the failed SQL logged by Render. No PDFs were fetched again.

The route order was **101, 102, 103, 104, 105, 106, 107, 108, 109, 111, 113, 213, then 214A**. The first 12 committed `changed` results, including 103 and 104. These are staging results, not publication results.

The real execution path is `render.yaml` → `python -m timetable_verification.check_sources` → `DailyChecker.run()` → `_check_operator()` → `upsert_discovered_source()` → HTTP PDF response → `MyCitiAdapter.parse_pdf()` → `pdfplumber` default word/table extraction → canonical validation/hash → `TimetableRepository.stage_download()`. The replay calls that deployed adapter and actual repository method. Disconnect experiments additionally execute `DailyChecker` with an offline requester and cached parsed outputs; no production checker is invoked.

`upsert_discovered_source()` commits separately, before downloading. `stage_download()` enters its own `with self.connection` transaction, locks the source with `SELECT ... FOR UPDATE`, checks the unique PDF/parser/import identity, and reads the approved baseline (falling back to pending/latest only if needed). For 214A the approved baseline was version **12703**, published 4 October. A separate pending quarantine version **30198**, parser `1.0.0`, already held the same PDF and a header-parse error. The new parser `1.1.1` therefore needs a new version.

The failing insert at `repository.py:752` writes **one version row**, with source/previous-version IDs, PDF and canonical hashes, URL and HTTP metadata, effective date, parser/import versions, route/direction/service-day metadata, the complete extraction JSONB, comparison JSONB, PDF BYTEA and its size. It then supersedes the old pending version, updates the source's current hashes and pending pointer, and inserts a `source_changed_review_required` event containing another copy of the comparison. These operations commit together on leaving the connection context. No passenger-facing routes/trips/stop-times are written. `record_check_result()` is a subsequent, separate transaction. Earlier routes cannot be rolled back by failure of 214A's transaction. Psycopg's connection context commits on success and attempts rollback on exception ([Psycopg documentation](https://www.psycopg.org/docs/connection.html)).

The live catalog was compared with the disposable schema: all columns/defaults/nullability of the five staging tables matched, as did source/version indexes, constraints and trigger behavior. Version indexes are its primary key, unique `(source_id, pdf_sha256, parser_version, import_version)`, `(source_id, first_downloaded_at DESC)` and `(review_status, first_downloaded_at DESC)`. Checks validate hashes, positive PDF size and review status; foreign keys reference source and previous version. Triggers are internal foreign-key triggers only: **no custom triggers or JSONB/BYTEA indexes**. Large values use normal TOAST storage; compression on disk does not eliminate the need to process the input values ([PostgreSQL TOAST documentation](https://www.postgresql.org/docs/18/storage-toast.html)).

Replay measurements follow. Sizes are serialized UTF-8 bytes using the actual Psycopg JSON adapter, not compressed disk sizes. SQL bytes include the adapted PDF literal and SQL escaping. Timings are client-observed `cursor.execute()` durations, including adaptation/transport/server execution, not isolated server CPU time. The Linux values below are three independent quiet-container trials; 103 and 104 were also each tested alone three times on native Postgres.

| Measurement | 103 control | 104 control | 214A |
|---|---:|---:|---:|
| PDF bytes | 109,629 | 144,229 | 903,713 |
| Directions / service groups | 2 / 6 | 2 / 6 | 2 / 6 |
| Parsed trip columns | 138 | 108 | 922 |
| Parsed stop-time cells | 1,794 | 2,700 | 24,894 |
| Cells with a scheduled time | 1,794 | 2,700 | 15,739 |
| Extraction JSON bytes | 215,906 | 320,619 | 2,919,237 |
| Comparison JSON bytes | 82,108 | 238,532 | 9,394,678 |
| Adapted version INSERT bytes | 518,431 | 848,775 | 14,122,491 |
| INSERT duration, quiet Linux trials | 8.5–9.4 ms | 13–15 ms | 240–271 ms |

214A has 27 stop rows in each of six direction/service groups. The other 9,155 cells are explicitly without a scheduled time, not additional database inserts. Its large comparison contains **15,701 added and 14,426 removed cells**, but only **8 changed-time cells** under the comparison's identity rules. Added/removed descriptions account for about 8.6 MB. Direction names and stop identities participate in diff keys; the former `To Dunoon` direction is now `To Pioneer Valley`, and stop structure also differs. These identity changes make much of the old/new data appear as removals/additions. Structural evidence adds another 0.79 MB, mainly trip patterns. This is a measured explanation of the payload size, not a recommendation to discard genuine timetable changes.

| Real staging experiment | Result | Database memory evidence |
|---|---|---|
| Native Postgres: 214A alone, 3 trials | 3 successes | Backend RSS peak 221.0–221.5 MiB |
| Native Postgres: same 12 then 214A, 3 trials | 3 successes | Backend RSS peak 229.4–230.5 MiB |
| Linux Postgres 18.3, 256 MiB cap: 103 + 104, 3 trials | 3 successes | Cgroup peak 100.7–101.0 MiB; no OOM |
| Same cap: 214A alone, 3 trials | 3 successes | Cgroup peak exactly 256 MiB; limit/reclaim events, no OOM |
| Same cap: same 12 then 214A, 3 trials | 3 successes | Peak exactly 256 MiB; limit/reclaim events, no OOM |
| 256 MiB + artificial concurrent allocation: controls, 3 trials | 3 successes | No OOM |
| Same pressure: 214A alone, 3 trials | 3 failures at 214A | `memory.events.oom_kill` increased by 1 each time; SIGKILL/recovery |
| Same pressure: same 12 then 214A, 3 trials | First 12 succeed; 214A fails in all 3 | Same direct OOM evidence |
| Linux 512 MiB, same 12 then 214A, 3 trials | 3 successes | Peak 301.1–304.2 MiB; no limit events/OOM |
| Linux 512 MiB + artificial allocation, same sequence | Success | Peak 430.5 MiB; no OOM |

The artificial load was a second Postgres connection holding a 64 MiB text value in a sleeping PL/pgSQL block. Its allocation overhead raised observed pre-replay cgroup usage to approximately 194–197 MiB, compared with approximately 91–115 MiB in quiet 256 MiB tests. **The OOM victim in all six stress failures was that artificial holder, not the 214A backend.** Postgres then terminated the other backends and recovered. Thus these tests demonstrate headroom-sensitive, database-wide failure triggered during this workload, not an exact reproduction of Render's killed-backend selection. The stress allocation itself can temporarily reach the limit; the controls nevertheless complete with no OOM. It is not evidence that Render ran that allocation.

Native RSS samples were taken via `ps`, with roughly 20–80 ms typical spacing and some larger scheduling gaps. They are sampled lower bounds; summed process RSS double-counts shared pages and is **not** a container working-set measurement. Peak backend RSS during the version insert alone was approximately 195–208 MiB; event insertion raised it further. The Linux tests use kernel cgroup `memory.peak` and `memory.events`, avoiding reliance on slow dashboard sampling. Linux cgroup accounting and Render's dashboard metric need not use identical definitions. Reaching a cap/reclaim counter is not itself an OOM kill.

The comparison with Render is necessarily incomplete. Native Postgres is 18.4 on macOS ARM64; Linux tests use the official 18.3 Bookworm image on ARM64. Render reports 18.3 on Debian. The host Python is 3.14.7, while the repository specifies 3.13.5; `pdfplumber==0.11.8` and `psycopg2-binary==2.9.12` match the pinned dependencies, and the failed-query PDF/canonical hashes match exactly. Settings matched include 64 MiB shared buffers, 1,654 KiB work_mem, 16 MiB maintenance_work_mem, 103 max connections, 640 MiB max WAL and pglz compression. Docker swap was disabled by setting memory and memory-swap to the same limit.

The disposable databases contain the relevant approved canonical baselines and prior pending quarantine versions, followed by the full repository schema. A fresh checker connection is opened after seeding, so setup allocations do not contaminate its memory baseline. Old approved PDF blobs are placeholders because staging never reads them; current PDFs and pending PDF bytes are exact. Minimal empty passenger tables support the migration's foreign keys/indexes. We did not clone Render's approximately 807 MiB database, 30,570 versions, historical table/TOAST/index layout, caches, extensions, monitoring, host architecture or real concurrent traffic. The same 12 routes are staged in the recorded order and connection, but local staging timing excludes network delays and reuses the once-parsed immutable outputs. These differences prevent concluding that Render must have OOMed or that 214A alone always fails.

Read-only [Render database](https://dashboard.render.com/d/dpg-d7r1m867r5hc7393uj10-a) and [cron](https://dashboard.render.com/cron/crn-da23g8vlk1mc73an770g) evidence:

- Build event records commit `1d458f1`; deploy completed at **21:11:33 UTC**. Run 109 started in the database at **21:13:17.618 UTC**.
- Successful check results span **21:13:22.746–21:14:33.125 UTC**. There are exactly 12, all changed with HTTP 200.
- At **21:15:13.819499881 UTC**, Postgres reports client backend **PID 4113736** killed by signal 9. This PID matches the cron connection's log identity. The failed statement is the version insert with source 14, previous version 12703, 214A URL, parser 1.1.1 and the exact hashes above.
- All backends were terminated and recovery began. The same postmaster logged readiness at **21:15:15.626316564 UTC**, about **1.807 seconds** later. This is backend crash/recovery evidence, not evidence of a whole-container restart.
- The cron's first route error says 214A, staging, HTTP 200, `connection already closed`. Its following **29** discovered routes failed at source registration with no HTTP status. The cron then failed at `mark_missing_sources`; its outer failure handler failed again on the closed connection.
- The cron event ended at **21:15:31.089 UTC**, exit 1, `evicted:false`. A publication-worker exit-1 event at 21:15:14.577 is consistent with another client losing the database; it supplies no DB OOM diagnosis.
- Memory at **21:14:30** was **179.53 MiB**, at **21:15:00** **166.55 MiB**, and at **21:15:30** **57.86 MiB**, against a **256 MiB** limit. The finest connector resolution is 30 seconds. These samples miss the kill at 21:15:13.819. Active-connection samples were 2 just before it; they do not identify the other workload or its transient memory use.
- A database-log search from 21:00–21:25 for OOM, memory, kill, shutdown, restart, eviction and maintenance indicators returned the SIGKILL entry, with no direct OOM reason. The events tool supports services, not Postgres. Kernel OOM logs, cgroup OOM counters and DB host/platform event history for the incident were not available through this connector. SIGKILL is consistent with OOM, but other external termination remains possible ([PostgreSQL kernel-resource discussion](https://www.postgresql.org/docs/18/kernel-resources.html)).

Run 109 was still `running`, with null error/finish time and zero aggregate counters when read. Its 12 durable result rows are the reliable progress evidence; the summary fields are only written at finalization. Nothing in this investigation changes that row.

Disconnect experiments used `pg_terminate_backend()` on the harness's own disposable connection immediately before the version insert and after that insert but before commit. A separate injected failure closed the connection immediately after a successful commit to model a lost commit acknowledgement. All three went through the real checker:

- Before/after uncommitted insert: first cursor error was `OperationalError` reporting unexpected server closure. The connection context's rollback raised `InterfaceError: connection already closed`. The checker logged that secondary error, attempted result recording, tried registering the next route, attempted missing-source reconciliation and finally tried finalization using the dead connection. The primary exception survives in Python exception context at the first boundary but is lost from the route's short log and later terminal traceback.
- After committed staging/lost acknowledgement: 214A's version, pending pointer and source event already existed, but its check-result row did not. A failed client operation does not prove the staging transaction rolled back.
- A fresh connection successfully ran the existing conditional `fail_running_check()` in each disposable database. A second finalization attempt did not overwrite the saved failure because it uses `WHERE status='running'`.
- Replay into a **new run** returned 103 unchanged, preserving its already committed version and result. For 214A it created one version if the transaction had aborted, or returned the committed version unchanged if the acknowledgement was lost. A repeated stage made no new version/event or immutable-state changes. The approved baseline stayed approved; publication tables stayed empty.
- Versions have durable uniqueness plus a per-source row lock. **Check results do not have a per-run/source uniqueness constraint:** repeating `record_check_result()` in the same run appends a duplicate. It does not overwrite the old result, but the entire checker is not a resumable, exactly-once operation. Do not blindly replay run 109 or implement unqualified same-run retries.

The smallest recommended change has two parts. First, make loss of the database fatal to the checker: classify a closed/unusable connection and SQLSTATE connection/shutdown failures, preserve the original exception and stage/source context, and stop immediately before any further registrations, downloads, missing-source processing, GABS automation or audit. A failed rollback must not replace the original exception: use a transaction helper that attempts rollback only when possible and protects cleanup errors. At the run boundary, retain the primary failure, capture known progress/commit uncertainty, and use a **new connection** with bounded connection/statement timeouts and bounded recovery retries to finalize only a still-running row. Log secondary finalization failures separately and re-raise the primary error. Do not reconnect and continue staging blindly. Ordinary PDF/parser/data errors should retain existing per-source handling.

If recovery outlasts that bounded finalizer, emit an explicit `run_finalization_pending` record. Reconciliation must prove the checker is no longer active, using a lease/heartbeat or a session-scoped singleton advisory lock adopted by all checkers, plus expiry/terminal cron evidence; age alone is insufficient. Reconstruct known committed progress from result/event rows and mark the old run failed without deleting evidence or claiming that an unacknowledged write rolled back. Start any later crawl as a new run. Do not apply that reconciliation to run 109 as part of this investigation.

Second, the measured workload has insufficient comfortable headroom at **256 MiB**. Moving to **at least 512 MiB** is the smallest operational mitigation supported by these tests: all tested 512 MiB workloads passed, including artificial pressure. This is a proposed capacity mitigation, not a claim of proven Render OOM or a guarantee under unmeasured production concurrency. Confirm the platform's kernel/cgroup kill evidence at 21:15:13.819 with Render before labeling the incident definitively. No resizing was performed.

If remaining on 256 MiB is required, address the measured payload: retain full immutable extraction/PDF evidence, store bounded comparison summaries/counts/structural flags for routine staging and events, and compute or separately retrieve exhaustive cell diffs when needed. Clearly mark omitted detail; do not silently truncate review evidence. Simply removing the event's duplicate comparison reduces later memory but cannot prevent the initial version-insert spike where Render failed. A parser-specific 214A workaround, index change, or generic retry loop is not justified by the evidence.

Recommended regression coverage for the proposed implementation:

1. Real saved 103/104/214A PDFs and historical approved/pending state through the actual repository; exact hashes/counts, isolated and ordered-prefix staging, bounded payload/memory checks if payload behavior changes.
2. Real backend termination before insert and after insert/before commit: stop at the first database failure; never attempt the next registration/HTTP request, missing-source update, automation or audit.
3. Preserve the primary database exception when rollback fails, when fresh reconnection fails and when finalization fails. Assert stage/source/run context remains logged and finalization failures are separate.
4. Recovery finalization through a fresh connection, bounded retries, conditional terminal update, known progress retained and no overwrite of an already terminal run (including a lost finalization acknowledgement).
5. Lost staging-commit acknowledgement: retain the committed version/event; fresh-run replay must reuse it. Pre-commit termination must roll back version/pointer/event together. Earlier routes' committed results and approved versions remain intact.
6. Explicitly test append-only same-run result behavior; if resumable runs are later introduced, define an idempotency key/result policy before adding retries.
7. Stale reconciliation must refuse an actively owned run and succeed only after ownership expiry/death. Normal parse/HTTP failures must still be isolated per source.

The three disconnect/replay experiments and assertions passed. Existing focused checker, repository and parser suite: **48 tests passed**. No fix was deployed or implemented in production code.

Reproduction uses the retained local evidence directory `/private/tmp/fika-run109-investigation` and saved PDFs `/private/tmp/fika-myciti-replay-2026-12-02`. The former contains baseline JSON exports, pre-run quarantine rows, live schema/settings, raw Render logs/metrics, native and Linux results, and verification output. These are prior read-only exports, not a request to re-query production. The scripts require them and never fetch PDFs or accept a production DSN.

```sh
# From the repository root. Start the already-initialized isolated cluster:
pg_ctl -D /private/tmp/fika-run109-investigation/pgdata \
  -l /private/tmp/fika-run109-investigation/postgres.log \
  -o "-k /private/tmp/fika-run109-investigation -p 55439 -c listen_addresses='' -c shared_buffers=64MB -c max_connections=103 -c work_mem=1654kB -c maintenance_work_mem=16MB -c max_wal_size=640MB" start
PYTHONPATH=. .venv/bin/python scripts/investigate_run109.py
.venv/bin/python scripts/investigate_run109_verify.py
# Official image already downloaded; each experiment creates a new local container:
.venv/bin/python scripts/investigate_run109_linux.py
.venv/bin/python scripts/investigate_run109_linux.py --pressure
.venv/bin/python -m unittest tests_python.test_checker tests_python.test_repository tests_python.test_myciti -q
```

For a fresh native cluster, first run `initdb -D /private/tmp/fika-run109-investigation/pgdata -A trust --no-locale -E UTF8` in an empty destination. Never initialize over the retained cluster. The image used is `postgres:18.3-bookworm`, digest `sha256:80630f83606d8db77d30b3851b16a9f78be2d0d4dda6f7b82a1fdca5ebe3acba`. Test containers are stopped after each experiment and retained for inspection. The native cluster is stopped after investigation; local evidence is retained. See [machine-readable measurements](postgres-run109-measurements-2026-12-02.json).
