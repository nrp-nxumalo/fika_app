import unittest
from types import SimpleNamespace
from unittest.mock import Mock

import psycopg2

from tests_python.test_checker import FakeAdapter, FakeRepository, FakeRequester
from timetable_verification.check_sources import DailyChecker
from timetable_verification.repository import TimetableRepository
from timetable_verification.transactions import database_unavailable, transaction


class RunRecoveryTest(unittest.TestCase):
    def test_failed_rollback_preserves_original_exception(self):
        conn = Mock(closed=False)
        conn.__enter__ = Mock()
        conn.__exit__ = Mock(side_effect=psycopg2.InterfaceError('rollback failed'))
        original = psycopg2.OperationalError('original connection failure')
        with self.assertRaises(psycopg2.OperationalError) as raised:
            with transaction(conn):
                raise original
        self.assertIs(raised.exception, original)
        self.assertIn('rollback failed', raised.exception.__notes__[0])

    def test_dead_connection_skips_rollback(self):
        conn = Mock(closed=True)
        conn.__enter__, conn.__exit__ = Mock(), Mock()
        with self.assertRaisesRegex(RuntimeError, 'original'):
            with transaction(conn):
                raise RuntimeError('original')
        conn.__exit__.assert_not_called()

    def test_failure_aborts_before_results_missing_automation_and_audit(self):
        original = psycopg2.OperationalError('socket lost')
        repo = FakeRepository()
        repo.connection = SimpleNamespace(closed=False)
        def fail(**kwargs):
            repo.connection.closed = True
            raise original
        repo.stage_download = fail
        repo.record_check_result = Mock(side_effect=AssertionError('must not record on dead session'))
        repo.mark_missing_sources = Mock(side_effect=AssertionError('must not infer missing'))
        repo.ensure_weekly_audit_plan = Mock(side_effect=AssertionError('must not audit'))
        repo.finalize_failed_check = Mock(side_effect=RuntimeError('secondary finalization failure'))
        other = FakeAdapter('GABS')
        other.discover = Mock(side_effect=AssertionError('must not start next operator'))
        logs = []
        with self.assertRaises(psycopg2.OperationalError) as raised:
            DailyChecker(repository=repo,requester=FakeRequester(),adapters=[FakeAdapter('MyCiti'),other],log=logs.append).run()
        self.assertIs(raised.exception, original)
        repo.record_check_result.assert_not_called()
        repo.mark_missing_sources.assert_not_called()
        repo.ensure_weekly_audit_plan.assert_not_called()
        other.discover.assert_not_called()
        saved = repo.finalize_failed_check.call_args.kwargs
        self.assertEqual(saved['failure']['stage'], 'staging')
        self.assertEqual(saved['failure']['source_key'], 'A1')
        self.assertEqual(saved['operator_results']['MyCiti']['downloaded'], 1)
        self.assertTrue(any(x['event']=='run_finalization_pending' for x in logs))

    def test_fresh_finalization_retries_are_bounded_and_separately_logged(self):
        factory = Mock(side_effect=psycopg2.OperationalError('still recovering'))
        repo = TimetableRepository(SimpleNamespace(), connection_factory=factory)
        logs, delays = [], []
        self.assertFalse(repo.finalize_failed_check(10,'original',counts={},operator_results={},
            failure={'stage':'staging'},log=logs.append,sleep=delays.append,monotonic=lambda:0))
        self.assertEqual(factory.call_count,3)
        self.assertEqual(delays,[1,2])
        self.assertEqual([x['event'] for x in logs],['run_finalization_failed']*3+['run_finalization_pending'])

    def test_data_errors_are_not_connection_errors(self):
        self.assertFalse(database_unavailable(psycopg2.IntegrityError('constraint'), SimpleNamespace(closed=False)))
        self.assertFalse(database_unavailable(ValueError('bad PDF')))
