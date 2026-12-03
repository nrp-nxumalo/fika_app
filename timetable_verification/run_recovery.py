"""Exclusive checker ownership and bounded, fresh-session finalization."""
import time

import psycopg2.extras

from .transactions import transaction


CHECK_LOCK = 'fika:timetable-source-daily'


class RunRecoveryMixin:
    def acquire_check_lock(self):
        with transaction(self.connection), self.connection.cursor() as cursor:
            cursor.execute('SELECT pg_try_advisory_lock(hashtext(%s))', (CHECK_LOCK,))
            self._check_lock_held = bool(cursor.fetchone()[0])
        return self._check_lock_held

    def release_check_lock(self):
        if self._check_lock_held:
            try:
                with transaction(self.connection), self.connection.cursor() as cursor:
                    cursor.execute('SELECT pg_advisory_unlock(hashtext(%s))', (CHECK_LOCK,))
            finally:
                self._check_lock_held = False

    def reconcile_running_checks(self):
        if not self._check_lock_held:
            raise RuntimeError('Checker ownership is required for reconciliation')
        with transaction(self.connection), self.connection.cursor() as cursor:
            cursor.execute('''WITH progress AS (
                SELECT check_run_id, count(DISTINCT (operator, source_key)) AS observed,
                    count(*) FILTER (WHERE http_status IS NOT NULL) AS downloaded,
                    count(*) FILTER (WHERE outcome IN ('new','changed')) AS changed,
                    count(*) FILTER (WHERE outcome='unchanged') AS unchanged,
                    count(*) FILTER (WHERE outcome IN ('failed','missing')) AS failed
                FROM timetable_source_check_results WHERE check_run_id IN
                    (SELECT id FROM timetable_source_check_runs WHERE status='running' AND recovery_managed)
                GROUP BY check_run_id
            ) UPDATE timetable_source_check_runs r SET status='failed',finished_at=now(),
                error=COALESCE(r.error,'Checker session ended before finalization; committed evidence retained.'),
                sources_discovered=GREATEST(r.sources_discovered,COALESCE(p.observed,0)),
                sources_downloaded=GREATEST(r.sources_downloaded,COALESCE(p.downloaded,0)),
                sources_changed=GREATEST(r.sources_changed,COALESCE(p.changed,0)),
                sources_unchanged=GREATEST(r.sources_unchanged,COALESCE(p.unchanged,0)),
                sources_failed=GREATEST(r.sources_failed,COALESCE(p.failed,0)),
                operator_results=r.operator_results || jsonb_build_object('recovery',jsonb_build_object(
                    'reconciled',true,'counts_incomplete',true,'commit_outcome','unknown',
                    'staging_events',(SELECT count(*) FROM timetable_source_events e WHERE e.check_run_id=r.id)))
                FROM (SELECT runs.id,progress.* FROM timetable_source_check_runs runs
                    LEFT JOIN progress ON progress.check_run_id=runs.id) p
                WHERE r.id=p.id AND r.status='running' AND r.recovery_managed RETURNING r.id''')
            return [row[0] for row in cursor.fetchall()]

    def finalize_failed_check(self, run_id, error, *, counts, operator_results, failure, log=None,
                              sleep=time.sleep, monotonic=time.monotonic):
        """Never reuse the failed connection or continue the interrupted crawl."""
        deadline = monotonic() + 30
        results = {**operator_results, 'recovery': {**failure, 'counts_incomplete': True}}
        for attempt in range(3):
            if monotonic() >= deadline:
                break
            if attempt:
                sleep(attempt)
            fresh = None
            try:
                if self._connection_factory is None:
                    raise RuntimeError('No fresh database connection factory configured')
                fresh = self._connection_factory(connect_timeout=3,
                    options='-c statement_timeout=3000 -c lock_timeout=2000')
                with transaction(fresh), fresh.cursor() as cursor:
                    cursor.execute('''UPDATE timetable_source_check_runs SET status='failed',finished_at=now(),
                        error=%s,sources_discovered=%s,sources_downloaded=%s,sources_changed=%s,
                        sources_unchanged=%s,sources_failed=%s,operator_results=%s
                        WHERE id=%s AND status='running' ''',
                        (error[:10000],counts.get('discovered',0),counts.get('downloaded',0),
                         counts.get('changed',0),counts.get('unchanged',0),counts.get('failed',0),
                         psycopg2.extras.Json(results),run_id))
                return True
            except Exception as secondary:
                if log:
                    log({'event':'run_finalization_failed','run_id':run_id,'attempt':attempt+1,
                         'error':str(secondary),'error_type':type(secondary).__name__})
            finally:
                if fresh is not None:
                    try:
                        fresh.close()
                    except Exception:
                        pass
        if log:
            log({'event':'run_finalization_pending','run_id':run_id,**failure})
        return False
