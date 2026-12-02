# MyCiTi parser replay — 2 December 2026

Local reproduction and implementation only. No database connection, cron invocation, publication, deployment or commit was made. The 42 source PDFs were downloaded once and the same SHA-256 hashes were replayed before and after the change. Per-source hashes and outcomes are in [the JSON report](myciti-parser-replay-2026-12-02.json).

## Confirmed extraction mismatch

The checked-in deployment entry point is `render.yaml` → `python -m timetable_verification.check_sources` → `DailyChecker._check_operator` → `MyCitiAdapter.parse_pdf` → `pdfplumber.open(BytesIO(pdf_bytes))` → `_page_data`, which calls `page.extract_words()` and `page.extract_tables()` with default settings. Canonical validation follows parsing. The local replay called the adapter directly; it did not execute `DailyChecker` or connect to a repository.

The dependency is the pinned `pdfplumber==0.11.8` (with its pinned `pdfminer.six==20251107`). Local tests used Python 3.14.7; the repository specifies Python 3.13.5. This reproduces the checked-in extractor and dependency, not an independently inspected production runtime.

| Page-1 field | Known-good archived 242 fixture | Current 103 PDF |
| --- | --- | --- |
| Route code | `242:` at height 13.5 | `103` at height 11.0 |
| Title | Height 13.5 | En dash and title at height 10.0 |
| Service | Height 12.0 | Height 7.3 |
| Direction | `Direction: To 242 Swawel`, height 10.5 | `To Oranjezicht`, height 8.5 |
| Tables | One 12-row, 3-column grid | One decorative 3-row, 1-column table plus the 13-row, 25-column grid |

For 103, all three old font-height selections returned `[]`; the unchanged adapter raised `103-timetable.pdf page 1: missing route code/title`. The captured route words are `['103', '–', 'ORANJEZICHT', '-', 'GARDENS', '-', 'CIVIC', 'CENTRE']`. The separator changed from a colon to an en dash, but font selection was the immediate failure. Internal title separators remain ASCII hyphens. The captured word strings contain no whitespace characters or embedded newlines. Unicode whitespace and wrapped titles are covered defensively in tests, not claimed as the observed cause.

The trip summary sits on the title's visual line in a different font size. Service, direction and fare legend share a second visual line, also in different sizes. Selecting their respective sizes keeps them out of the route title. Some PDFs return spanning header rows within the timetable grid instead of a separate decorative table; those are filtered using their `None` continuation cells.

## Implementation

Only the MyCiTi adapter and its parser-version constant change production code. The parser accepts the observed layout plus the legacy layout, normalizes the code/title separator, requires a nonempty title, and checks every PDF route code against `source.source_key`. Numeric and alphanumeric codes remain exact matches. Legacy direction codes must agree with the header. Modern direction names are preserved verbatim, including `Table View` on loop routes 213/223; their route code comes from the validated page header.

Two distinct repeated-stop cases were confirmed:

- **Separate visits:** 104 page 1 has Breakwater at zero-based rows 8 and 10, with Waterfront between them (06:19 and 06:22 in the first trip). D08 page 1 has Bolt at rows 8 and 10, with Omuramba between them (05:40 and 05:46). Visual PDF inspection confirms separate rows. The adapter preserves every row/time and adds `(visit 1)`, `(visit 2)` qualifiers to repeated names to satisfy the existing unique-name contract. Qualifiers express row order, not inferred platform identities. It requires non-adjacent rows and differing scheduled times within at least one shared trip. Identical, adjacent or otherwise ambiguous repeats still fail; global canonical validation is unchanged.
- **Stacked trip blocks:** 237 page 1 visibly labels “Trips 1–27 of 54” and “Trips 28–54 of 54”, with the same 13 stops in both. The extractor joins these into one 26-row table. An `Arr` → `Dep` boundary now splits complete blocks, and their identical ordered stop lists are merged horizontally. The result is 54 trips over 13 stops, not 27 trips over 26 stops. Different stop orders still fail. This also handles the same layout on other replayed routes.

An additional archived 103 PDF also parses. The older local 104 PDF remains rejected as ambiguous: its two Breakwater rows have identical time vectors (both start 06:19 in the outward weekday service). This is distinct from the current 104 PDF, whose separate visits have different times and parse successfully. The old file already failed duplicate-name validation before this change; the fix does not guess how to repair its times.

The existing 242 fixture's canonical output is byte-equivalent before and after the fix (canonical SHA-256 `71236edc15b05f0850a5ec073daa19af768bf116f27eb3e8797398881ecc136c`). MyCiTi `PARSER_VERSION` is now `fika-timetable-parser/1.1.1`. Golden Arrow, global validators, canonical schema/import versions, discovery and publication logic are unchanged.

Vertical stop continuation is handled before the existing merger for additional trip columns. The modern printed stop/trip count identifies an incomplete grid. Continuation pages must be physically consecutive and repeat the route code/title, direction, service label, counts and departure range. Every row must retain the printed number of trip columns, with a single starting `Dep` and final `Arr`, and the assembled stop count must match exactly. Same-position columns must have compatible times across the page break; rows and columns are never sorted or shifted. Missing, conflicting or ambiguous continuation pages remain errors. Legacy and complete-grid parsing paths retain their previous behavior.

## Tests and fixtures

`tests_python/test_myciti.py` covers exact extractor-output reproduction, the whole 103 PDF, code/title/direction/service and representative times, legacy canonical equivalence, numeric/alphanumeric codes, colon/hyphen/en dash, Unicode whitespace and line breaks, genuinely missing/mismatched headers, malformed rows, genuine repeat visits, stacked trip blocks, and rejection of ambiguous duplicate rows/changed stop order. Route 108 tests check every raw time in its original trip column across both page breaks, missing/orphaned pages, conflicting headers, inconsistent column/stop counts, invalid terminal markers, and reordered or unverifiable columns.

The four `myciti_*_page1.json` fixtures preserve unmodified default `extract_words()` and `extract_tables()` output for 103, 104, 237 and D08, with source URL, capture date, PDF hash and extractor version. `myciti_103.pdf.b64` preserves the complete six-page source PDF; `myciti_108.pdf.b64` preserves the complete four-page Route 108 PDF (SHA-256 `8f465383376dfb9a9a6abf2598b9160b1ac785d3732fde722ef9f23d96c6ccd8`). The existing legacy 242 PDF fixture is retained.

Commands run:

```sh
.venv/bin/python -m unittest tests_python.test_myciti tests_python.test_adapters.RealMyCitiPdfTest tests_python.test_canonical_and_diff tests_python.test_checker tests_python.test_report_run -v
.venv/bin/python -m unittest discover -s tests_python -v
git diff --check
```

Results: **42 focused tests passed**; full suite **112 tests, 86 passed and 26 integration tests skipped**. No integration test database was configured or used.

## Local replay

Before: **0/42 parsed**, all 42 failing at route-header extraction. After: **42/42 parsed**. The Route 108 follow-up improves the previous 41/42 result to 42/42; all other 41 canonical outputs remain byte-identical. No download, parse or validation failures remain in this cached sample. Independent extraction of the printed header summaries confirms that all 42 routes match both stop and trip counts for every direction/service group.

Route **108** splits stops vertically across pages: page 1 contains 43 stops, then page 2 contains Bayview, Marlin and Hangberg; the reverse direction has the same 43+3 split on pages 3–4. The new join preserves all 46 stops in both directions: **33 trips to Hangberg and 37 to Adderley**. In the first outward trip, Oceana 06:49 continues to Bayview 06:50, with Marlin and Hangberg explicitly unserved. The last outward trip reaches Hangberg at 21:31. In the first return trip, Alfred 06:35 continues to Riebeeck 06:38, Adderley 06:40 and Adderley Holding 06:44. Missing continuation pages are rejected instead of accepting a 43-stop partial result.

Trip counts below count canonical trip columns across all directions and service groups, not total departures per calendar week.

| Route | Result | Directions | Trips |
| --- | --- | ---: | ---: |
| 101 | Pass | 2 | 84 |
| 102 | Pass | 2 | 298 |
| 103 | Pass | 2 | 138 |
| 104 | Pass | 2 | 108 |
| 105 | Pass | 2 | 192 |
| 106 | Pass | 2 | 342 |
| 107 | Pass | 2 | 320 |
| 108 | Pass | 2 | 70 |
| 109 | Pass | 2 | 230 |
| 111 | Pass | 2 | 84 |
| 113 | Pass | 2 | 78 |
| 213 | Pass | 1 | 69 |
| 214A | Pass | 2 | 922 |
| 214B | Pass | 2 | 26 |
| 214C | Pass | 2 | 204 |
| 215 | Pass | 2 | 252 |
| 216 | Pass | 2 | 269 |
| 223 | Pass | 1 | 66 |
| 231 | Pass | 2 | 204 |
| 233 | Pass | 2 | 31 |
| 234 | Pass | 2 | 164 |
| 235 | Pass | 2 | 177 |
| 236 | Pass | 2 | 284 |
| 237 | Pass | 2 | 308 |
| 244 | Pass | 2 | 237 |
| 245 | Pass | 2 | 224 |
| 246 | Pass | 2 | 146 |
| 260 | Pass | 2 | 116 |
| 261 | Pass | 2 | 652 |
| 262 | Pass | 2 | 120 |
| D01 | Pass | 2 | 218 |
| D02 | Pass | 2 | 196 |
| D03 | Pass | 2 | 33 |
| D04 | Pass | 2 | 153 |
| D05 | Pass | 2 | 16 |
| D08 | Pass | 2 | 232 |
| T01 | Pass | 2 | 417 |
| T01X | Pass | 2 | 21 |
| T02 | Pass | 2 | 122 |
| T02X | Pass | 2 | 33 |
| T03 | Pass | 2 | 500 |
| T04 | Pass | 2 | 166 |

## Missing sources — separate discovery result

The user supplied run 107's missing keys: **118, 241, 242, 243, 264**. The runtime expected list is the set of non-withdrawn `timetable_sources` rows used by `mark_missing_sources()`, not a static repository file. No production query was made. Current discovery still returns 42 routes and excludes all five supplied keys. Direct local GET checks of each official PDF URL returned **HTTP 200** with a PDF, so these are missing catalogue links, not failed downloads among the discovered 42. They remain separate missing-source findings; an available URL does not prove currency or authorize republication.

| Missing key | Identity from PDF header | Older local PDF available? | Current direct PDF HTTP |
| --- | --- | --- | --- |
| 118 | Hangberg – Imizamo Yethu – Sea Point – Adderley | Yes | 200 |
| 241 | Atlantis – Avondale – Beacon Hill | Yes | 200 |
| 242 | Atlantis – Protea Park – Sherwood | Yes | 200 |
| 243 | Atlantis – Pella – Mamre | Yes | 200 |
| 264 | Century City – Century City Rail | No; identity confirmed from current direct PDF | 200 |

The older local PDFs were used for route identity only. The current [catalogue](https://www.myciti.org.za/en/timetables/timetable-downloads/) omits these links. Direct PDFs follow `https://www.myciti.org.za/docs/route-timetables/<key>-timetable.pdf`, including [264](https://www.myciti.org.za/docs/route-timetables/264-timetable.pdf).

Existing missing-source behavior is retained: a missing check result and review event are recorded, `auto_withdrawn` remains false, and existing passenger-facing schedules are not deleted. The checker/report tests still cover missing/error visibility.

## Separate festive follow-up

Successful parsing of these regular PDFs does not demonstrate that festive schedules are ingested, published or served. Holiday timetable discovery/date applicability and rider-facing verification remain a separate follow-up. Once that data is ingested, verify D08's **22:35 Century City departure for 4–23 December**. No festive-serving claim is made by this replay.

Local downloaded evidence, before/after logs and the offline replay helpers are retained at `/private/tmp/fika-myciti-replay-2026-12-02`. From the repository root, replay the cached PDFs without network or database access using:

```sh
PYTHONPATH=. .venv/bin/python /private/tmp/fika-myciti-replay-2026-12-02/replay.py after-108-fix
PYTHONPATH=. .venv/bin/python /private/tmp/fika-myciti-replay-2026-12-02/audit_counts.py
```
