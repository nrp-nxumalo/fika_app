"""Daily official-source check and weekly audit-plan entry point."""

from __future__ import annotations

import argparse
import json
import os
import time
import traceback
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence

from .adapters import GabsAdapter, MyCitiAdapter, OperatorAdapter
from .audit import DEFAULT_AUDIT_SAMPLE_SIZE
from .canonical import content_sha256, extraction_metadata, sha256_bytes
from .http import DEFAULT_MIN_INTERVAL_SECONDS, PoliteRequester, RequestFailure
from .repository import IncompleteCatalogueError, TimetableRepository
from .transactions import database_unavailable


def _env_float(name: str, default: float) -> float:
    value = os.environ.get(name)
    return float(value) if value not in (None, "") else default


def _env_int(name: str, default: int) -> int:
    value = os.environ.get(name)
    return int(value) if value not in (None, "") else default


def selected_adapters(operator: str) -> List[OperatorAdapter]:
    adapters: List[OperatorAdapter] = [MyCitiAdapter(), GabsAdapter()]
    if operator == "all":
        return adapters
    expected = "MyCiti" if operator.casefold() == "myciti" else "GABS"
    return [adapter for adapter in adapters if adapter.operator == expected]


def emit_log(record: Mapping[str, Any]) -> None:
    print(json.dumps(record, ensure_ascii=False, sort_keys=True, default=str), flush=True)


def compact_result(result: Mapping[str, Any]) -> Dict[str, Any]:
    """Keep verbose review evidence in PostgreSQL, not one enormous log line."""
    compact = dict(result)
    for field in ("warnings", "errors", "timetables"):
        if field in compact:
            compact[field + "_count"] = len(compact.pop(field))
    return compact


def document_errors(document: Mapping[str, Any]) -> List[Dict[str, Any]]:
    return [
        {"timetable_number": item.get("timetable_number"),
         "pages": item.get("pages", []), "error": item["error"]}
        for item in [*document.get("sections", []), *document.get("issues", [])]
        if item.get("error")
    ]


class DailyChecker:
    def __init__(
        self,
        *,
        repository: TimetableRepository,
        requester: PoliteRequester,
        adapters: Sequence[OperatorAdapter],
        audit_sample_size: int = DEFAULT_AUDIT_SAMPLE_SIZE,
        log: Optional[Callable[[Mapping[str, Any]], None]] = None,
    ) -> None:
        self.repository = repository
        self.requester = requester
        self.adapters = list(adapters)
        self.audit_sample_size = max(100, int(audit_sample_size))
        self.log = log

    def _log(self, event: str, run_id: int, **details: Any) -> None:
        if self.log is not None:
            self.log({"event": event, "run_id": run_id, **details})

    def run(self) -> Mapping[str, Any]:
        self.repository.assert_schema()
        managed = hasattr(self.repository, 'acquire_check_lock')
        if managed and not self.repository.acquire_check_lock():
            if self.log:
                self.log({'event': 'check_skipped', 'reason': 'already_running'})
            return {'status': 'skipped', 'reason': 'already_running', 'operator_results': {}}
        try:
            if managed:
                for abandoned in self.repository.reconcile_running_checks():
                    self._log('check_reconciled', abandoned, status='failed', counts_incomplete=True)
            return self._run_owned()
        finally:
            if managed:
                try:
                    self.repository.release_check_lock()
                except Exception as cleanup:
                    if self.log:
                        self.log({'event': 'check_lock_release_failed', 'error': str(cleanup)})

    def _run_owned(self) -> Mapping[str, Any]:
        if hasattr(self.repository, "migrate_gabs_sections"):
            self.repository.migrate_gabs_sections()
        run_id = self.repository.start_check_run()
        self._log("check_started", run_id)
        counts = {
            "discovered": 0,
            "downloaded": 0,
            "unchanged": 0,
            "changed": 0,
            "failed": 0,
        }
        operator_results: Dict[str, Any] = {}
        self._operator_results = operator_results
        self._failure = {}
        audit_failed = False
        try:
            for adapter in self.adapters:
                self._log("operator_started", run_id, operator=adapter.operator)
                result = self._check_operator(adapter, run_id, counts)
                operator_results[adapter.operator] = result
                self._log("operator_finished", run_id, operator=adapter.operator,
                          **compact_result(result))

            gabs_result = operator_results.get('GABS')
            # A fallback for the publication worker. It does not depend on this
            # check's catalogue, and runs first so reviews compare with live service.
            if gabs_result is not None and hasattr(self.repository, 'publish_scheduled_timetables'):
                try:
                    scheduled = self.repository.publish_scheduled_timetables()
                    operator_results['scheduled_publication'] = scheduled
                    counts['failed'] += len(scheduled.get('failed', []))
                    self._log("scheduled_publication_finished", run_id, **scheduled)
                except Exception as exc:
                    self._raise_if_database_unavailable(exc, stage='scheduled_publication')
                    counts['failed'] += 1
                    operator_results['scheduled_publication'] = {'published': [], 'failed': [], 'error': str(exc)}
                    self._log("scheduled_publication_failed", run_id, error=str(exc))

            if gabs_result is not None and hasattr(self.repository, 'review_gabs_timetables'):
                try:
                    automation = self.repository.review_gabs_timetables(run_id, gabs_result)
                    operator_results['gabs_automation'] = automation
                    counts['failed'] += automation.get('failed', 0)
                    for timetable in automation.get('timetables', []):
                        if timetable.get('error'):
                            self._log("automation_failed", run_id, **timetable)
                    self._log("automation_finished", run_id, **compact_result(automation))
                except Exception as exc:
                    self._raise_if_database_unavailable(exc, stage='automation')
                    counts['failed'] += 1
                    operator_results['gabs_automation'] = {'failed': 1, 'error': str(exc)}
                    self._log("automation_failed", run_id, error=str(exc))

            try:
                audit_result = self.repository.ensure_weekly_audit_plan(
                    check_run_id=run_id,
                    target_sample_size=self.audit_sample_size,
                )
                operator_results["weekly_audit"] = dict(audit_result)
                # A shortfall is expected during first-run bootstrap while all
                # downloaded sources await manual approval. Preserve it as an
                # evidence warning, but do not report a healthy daily source
                # check as failed. Exceptions in audit planning remain fatal.
                audit_failed = False
            except Exception as exc:
                self._raise_if_database_unavailable(exc, stage='audit')
                audit_failed = True
                operator_results["weekly_audit"] = {
                    "status": "failed",
                    "error": str(exc),
                }
                self._log("audit_failed", run_id, error=str(exc))
                try:
                    self.repository.record_event(
                        event_type="audit_plan_failed",
                        check_run_id=run_id,
                        details={"error": str(exc)[:10000]},
                    )
                except Exception as record_error:
                    self._raise_if_database_unavailable(record_error, stage='audit_result')

            if counts["failed"] == 0 and not audit_failed:
                status = "succeeded"
            elif counts["downloaded"] or counts["discovered"]:
                status = "partial_failure"
            else:
                status = "failed"
            error = None
            if status != "succeeded":
                error = "One or more source checks or the weekly audit plan require attention."
            self.repository.finish_check_run(
                run_id,
                status=status,
                counts=counts,
                operator_results=operator_results,
                error=error,
            )
            return {
                "run_id": run_id,
                "status": status,
                "counts": counts,
                "operator_results": operator_results,
            }
        except Exception as exc:
            self._log("check_failed", run_id, error=str(exc))
            original = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))[:10000]
            try:
                if hasattr(self.repository, 'finalize_failed_check'):
                    self.repository.finalize_failed_check(run_id, original, counts=counts,
                        operator_results=operator_results, failure=self._failure, log=self.log)
                else:
                    self.repository.fail_running_check(run_id, original)
            except Exception as secondary:
                self._log('run_finalization_pending', run_id, error=str(secondary))
            raise

    def _raise_if_database_unavailable(self, error, **context):
        if database_unavailable(error, getattr(self.repository, 'connection', None)):
            self._failure = {**context, 'error_type': type(error).__name__,
                             'error': str(error), 'commit_outcome': 'unknown'}
            raise error

    def _check_operator(
        self,
        adapter: OperatorAdapter,
        run_id: int,
        counts: Dict[str, int],
    ) -> Mapping[str, Any]:
        result = {
            "discovered": 0,
            "downloaded": 0,
            "unchanged": 0,
            "changed": 0,
            "failed": 0,
            "missing": 0,
            "warnings": [],
            "errors": [],
            "failure_counts": {},
        }
        self._operator_results[adapter.operator] = result
        try:
            sources = adapter.discover(self.requester)
        except Exception as exc:
            result["failed"] = 1
            result["error"] = str(exc)
            counts["failed"] += 1
            result["failure_counts"]["discovery"] = 1
            self._log("discovery_failed", run_id, operator=adapter.operator, error=str(exc))
            return result

        result["discovered"] = len(sources)
        counts["discovered"] += len(sources)
        for source in sources:
            source_row: Optional[Mapping[str, Any]] = None
            response = None
            pdf_hash = None
            started = time.monotonic()
            stage = "source_registration"
            try:
                source_row = self.repository.upsert_discovered_source(
                    source,
                    parser_version=adapter.parser_version,
                )
                if source.discovery_warnings:
                    warning_details = {
                        "source_key": source.source_key,
                        "selected_url": source.url,
                        "alternate_urls": list(source.alternate_urls),
                        "warnings": list(source.discovery_warnings),
                    }
                    result["warnings"].append(warning_details)
                    self.repository.record_event(
                        event_type="catalogue_source_candidates_reviewed",
                        check_run_id=run_id,
                        source_id=int(source_row["id"]),
                        details=warning_details,
                    )
                stage = "download"
                response = self.requester.get_pdf(
                    source.url,
                    referer=source.catalogue_page,
                )
                counts["downloaded"] += 1
                result["downloaded"] += 1
                pdf_hash = sha256_bytes(response.body)
                stage = "parse"
                if adapter.operator == "GABS" and hasattr(adapter, "parse_document"):
                    try:
                        document = adapter.parse_document(source, response.body)
                    except Exception as exc:
                        document = {"sections": [], "issues": [{"error": str(exc), "pages": []}], "complete": False}
                    issues = document_errors(document)
                    for issue in issues:
                        self._log("section_parse_failed", run_id, operator=adapter.operator,
                                  source_key=source.source_key, url=source.url, **issue)
                    stage = "staging"
                    staging_started = time.monotonic()
                    staged = self.repository.stage_document(
                        run_id=run_id, source=source, source_id=int(source_row["id"]),
                        pdf_bytes=response.body, pdf_sha256=pdf_hash, document=document,
                        http_etag=response.headers.get("etag"),
                        http_last_modified=response.headers.get("last-modified"),
                        parser_version=adapter.parser_version,
                    )
                    self._log('source_staged', run_id, operator=adapter.operator,
                              source_key=source.source_key, pdf_bytes=len(response.body),
                              duration_ms=int((time.monotonic()-staging_started)*1000))
                    outcome = staged["outcome"]
                    counts[outcome] += 1
                    result[outcome] += 1
                    for field in ("changed", "unchanged", "failed"):
                        result["sections_" + field] = result.get("sections_" + field, 0) + staged[field]
                    if staged["failed"]:
                        counts["failed"] += 1
                        result["failed"] += 1
                        result["failure_counts"]["parse"] = result["failure_counts"].get("parse", 0) + 1
                        result["errors"].append({"source_key": source.source_key,
                            "url": source.url, "stage": "parse", "issues": issues})
                    stage = "record_result"
                    self.repository.record_check_result(
                        run_id=run_id, source=source, source_id=int(source_row["id"]),
                        outcome="failed" if staged["failed"] else outcome,
                        http_status=response.status, pdf_sha256=pdf_hash,
                        duration_ms=max(0, int((time.monotonic() - started) * 1000)),
                        error=json.dumps(issues, ensure_ascii=False) if staged["failed"] else None,
                    )
                    continue
                try:
                    extraction = adapter.parse_pdf(source, response.body)
                except Exception as parse_error:
                    self._log("source_parse_failed", run_id, operator=adapter.operator,
                              source_key=source.source_key, url=source.url, error=str(parse_error))
                    stage = "quarantine"
                    self.repository.stage_parse_failure(
                        run_id=run_id,
                        source=source,
                        source_id=int(source_row["id"]),
                        pdf_bytes=response.body,
                        pdf_sha256=pdf_hash,
                        error=str(parse_error),
                        http_etag=response.headers.get("etag"),
                        http_last_modified=response.headers.get("last-modified"),
                        parser_version=adapter.parser_version,
                    )
                    counts["changed"] += 1
                    result["changed"] += 1
                    stage = "parse"
                    raise
                stage = "staging"
                staging_started = time.monotonic()
                staged = self.repository.stage_download(
                    run_id=run_id,
                    source=source,
                    source_id=int(source_row["id"]),
                    pdf_bytes=response.body,
                    pdf_sha256=pdf_hash,
                    content_sha256=content_sha256(extraction),
                    extraction=extraction,
                    http_etag=response.headers.get("etag"),
                    http_last_modified=response.headers.get("last-modified"),
                    parser_version=adapter.parser_version,
                )
                self._log('source_staged', run_id, operator=adapter.operator,
                          source_key=source.source_key, pdf_bytes=len(response.body),
                          duration_ms=int((time.monotonic()-staging_started)*1000))
                counts[staged.outcome if staged.outcome == "unchanged" else "changed"] += 1
                result[staged.outcome if staged.outcome == "unchanged" else "changed"] += 1
                stage = "record_result"
                self.repository.record_check_result(
                    run_id=run_id,
                    source=source,
                    source_id=int(source_row["id"]),
                    outcome=staged.outcome,
                    http_status=response.status,
                    pdf_sha256=pdf_hash,
                    duration_ms=max(0, int((time.monotonic() - started) * 1000)),
                )
            except Exception as exc:
                counts["failed"] += 1
                result["failed"] += 1
                status = exc.status if isinstance(exc, RequestFailure) else (
                    response.status if response else None
                )
                failure = {"source_key": source.source_key, "url": source.url,
                           "stage": stage, "http_status": status, "error": str(exc)}
                result["errors"].append(failure)
                result["failure_counts"][stage] = result["failure_counts"].get(stage, 0) + 1
                self._log("source_failed", run_id, operator=adapter.operator, **failure)
                self._raise_if_database_unavailable(exc, source_key=source.source_key,
                                                    operator=adapter.operator, stage=stage)
                try:
                    self.repository.record_check_result(
                        run_id=run_id,
                        source=source,
                        source_id=int(source_row["id"]) if source_row else None,
                        outcome="failed",
                        http_status=status,
                        pdf_sha256=pdf_hash,
                        duration_ms=max(0, int((time.monotonic() - started) * 1000)),
                        error=str(exc),
                    )
                except Exception as record_error:
                    result.setdefault("result_recording_errors", []).append(str(record_error))
                    self._log("result_recording_failed", run_id, operator=adapter.operator,
                              source_key=source.source_key, error=str(record_error))
                    self._raise_if_database_unavailable(record_error, source_key=source.source_key,
                                                        operator=adapter.operator, stage='record_result')
            finally:
                # Do not retain the previous route's extraction while parsing the next.
                response = extraction = document = staged = None

        try:
            missing = self.repository.mark_missing_sources(
                run_id=run_id,
                operator=adapter.operator,
                discovered_keys=[source.source_key for source in sources],
            )
        except IncompleteCatalogueError as exc:
            result["failed"] += 1
            counts["failed"] += 1
            result["catalogue_coverage_error"] = str(exc)
            result["failure_counts"]["catalogue_coverage"] = 1
            self._log("catalogue_coverage_failed", run_id, operator=adapter.operator, error=str(exc))
            return result
        result["missing"] = missing
        if missing:
            result["failed"] += missing
            counts["failed"] += missing
            result["failure_counts"]["missing"] = missing
            self._log("sources_missing", run_id, operator=adapter.operator, missing=missing)
        return result


def dry_run(
    requester: PoliteRequester,
    adapters: Sequence[OperatorAdapter],
    *,
    limit: Optional[int] = None,
) -> Mapping[str, Any]:
    operator_results: Dict[str, Any] = {}
    failures = 0
    for adapter in adapters:
        sources = adapter.discover(requester)
        if limit is not None:
            sources = sources[: max(0, limit)]
        summaries = []
        for source in sources:
            try:
                response = requester.get_pdf(source.url, referer=source.catalogue_page)
                if adapter.operator == "GABS" and hasattr(adapter, "parse_document"):
                    document = adapter.parse_document(source, response.body)
                    failures += sum(bool(s.get("error")) for s in document["sections"]) + len(document["issues"])
                    summaries.append({"source_key": source.source_key, "url": source.url,
                        "pdf_sha256": sha256_bytes(response.body), "issues": document["issues"],
                        "sections": [{k: v for k, v in section.items() if k != "extraction"}
                                     for section in document["sections"]]})
                    continue
                extraction = adapter.parse_pdf(source, response.body)
                summaries.append(
                    {
                        "source_key": source.source_key,
                        "url": source.url,
                        "pdf_sha256": sha256_bytes(response.body),
                        "content_sha256": content_sha256(extraction),
                        "alternate_urls": list(source.alternate_urls),
                        "discovery_warnings": list(source.discovery_warnings),
                        **extraction_metadata(extraction),
                    }
                )
            except Exception as exc:
                failures += 1
                summaries.append(
                    {
                        "source_key": source.source_key,
                        "url": source.url,
                        "error": str(exc),
                    }
                )
        operator_results[adapter.operator] = {
            "discovered": len(sources),
            "sources": summaries,
        }
    return {
        "status": "succeeded" if failures == 0 else "failed",
        "dry_run": True,
        "operator_results": operator_results,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Check official MyCiTi and GABS PDFs and stage changes for review."
    )
    parser.add_argument(
        "--operator",
        choices=("all", "myciti", "gabs"),
        default="all",
        help="operator catalogue to check (default: all)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="download, fingerprint, and parse without database writes",
    )
    parser.add_argument(
        "--limit",
        type=int,
        help="limit PDFs per operator (dry-run only)",
    )
    parser.add_argument(
        "--database-url",
        default=os.environ.get("DATABASE_URL"),
        help="PostgreSQL URL (defaults to DATABASE_URL)",
    )
    parser.add_argument(
        "--min-request-interval",
        type=float,
        default=_env_float(
            "TIMETABLE_REQUEST_INTERVAL_SECONDS",
            DEFAULT_MIN_INTERVAL_SECONDS,
        ),
        help="seconds between requests to the same host; values below 1.5 are clamped",
    )
    parser.add_argument(
        "--request-jitter",
        type=float,
        default=_env_float("TIMETABLE_REQUEST_JITTER_SECONDS", 0.25),
        help="maximum random seconds added to host pacing (default: 0.25)",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=_env_int("TIMETABLE_HTTP_RETRIES", 3),
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=_env_float("TIMETABLE_HTTP_TIMEOUT_SECONDS", 60.0),
    )
    parser.add_argument(
        "--audit-sample-size",
        type=int,
        default=_env_int(
            "TIMETABLE_AUDIT_SAMPLE_SIZE",
            DEFAULT_AUDIT_SAMPLE_SIZE,
        ),
        help="weekly sample target (default: 200; minimum: 100)",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.limit is not None and not args.dry_run:
        raise SystemExit("--limit is only allowed with --dry-run")
    requester = PoliteRequester(
        min_interval_seconds=args.min_request_interval,
        jitter_seconds=args.request_jitter,
        retries=args.retries,
        timeout_seconds=args.timeout,
    )
    adapters = selected_adapters(args.operator)
    repository = None
    try:
        if args.dry_run:
            result = dry_run(requester, adapters, limit=args.limit)
        else:
            if not args.database_url:
                raise SystemExit("DATABASE_URL or --database-url is required")
            repository = TimetableRepository.connect(args.database_url, log=emit_log)
            result = DailyChecker(
                repository=repository,
                requester=requester,
                adapters=adapters,
                audit_sample_size=args.audit_sample_size,
                log=emit_log,
            ).run()
        if not args.dry_run:
            result = {**result, "operator_results": {
                name: compact_result(details) for name, details in result["operator_results"].items()
            }}
        emit_log(result)
        return 0 if result["status"] in ("succeeded", "skipped") else 1
    finally:
        if repository is not None:
            repository.close()


if __name__ == "__main__":
    raise SystemExit(main())
