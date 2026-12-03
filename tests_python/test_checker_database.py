"""Real transactions, connection loss, replay and checker ownership."""
import gzip
import json
import os
import unittest
import uuid

import psycopg2
import psycopg2.extras

from tests_python.test_canonical_and_diff import extraction
from tests_python.test_checker import FakeRequester
from timetable_verification.adapters import DiscoveredSource, MyCitiAdapter
from timetable_verification.canonical import content_sha256, sha256_bytes
from timetable_verification.check_sources import DailyChecker
from timetable_verification.diff import compare_extractions
from timetable_verification.repository import TimetableRepository


class FaultCursor:
    def execute(self, query, args=None):
        conn = self.connection
        insert = isinstance(query,str) and query.lstrip().startswith('INSERT INTO timetable_source_versions')
        if insert and conn.fault == 'before_insert':
            conn.fault = None
            conn.terminate()
        result = super().execute(query,args)
        if insert and conn.fault == 'after_insert':
            conn.fault = None
            conn.terminate()
        return result


class TupleCursor(FaultCursor, psycopg2.extensions.cursor):
    pass


class DictCursor(FaultCursor, psycopg2.extras.RealDictCursor):
    pass


class FaultConnection(psycopg2.extensions.connection):
    fault = None

    def cursor(self,*args,**kwargs):
        kwargs['cursor_factory'] = DictCursor if kwargs.get('cursor_factory') == psycopg2.extras.RealDictCursor else TupleCursor
        return super().cursor(*args,**kwargs)

    def __exit__(self,*args):
        result = super().__exit__(*args)
        if args[0] is None and self.fault == 'after_commit':
            self.fault = None
            self.close()
            raise psycopg2.OperationalError('lost commit acknowledgement')
        return result


class Adapter(MyCitiAdapter):
    def discover(self, _requester):
        return [DiscoveredSource('MyCiti',code,f'https://offline.test/{code}.pdf') for code in ['103','214A','104']]

    def parse_pdf(self, source, body):
        value = extraction()
        value['source_key'] = source.source_key
        value['routes'][0]['code'] = source.source_key
        return value


@unittest.skipUnless(os.environ.get('FIKA_SECTION_TEST_DSN'), 'isolated PostgreSQL DSN not configured')
class CheckerDatabaseTest(unittest.TestCase):
    def setUp(self):
        self.dsn = os.environ['FIKA_SECTION_TEST_DSN']
        self.schema = 'fika_recovery_' + uuid.uuid4().hex
        self.admin = psycopg2.connect(self.dsn)
        self.admin.autocommit = True
        with self.admin.cursor() as c:
            c.execute('CREATE SCHEMA ' + self.schema)
        self.conn = self.connect(faults=True)
        with self.conn,self.conn.cursor() as c:
            c.execute('''CREATE TABLE routes(id serial PRIMARY KEY,name text,code text,agency text,effective_date date);
                CREATE TABLE directions(id serial PRIMARY KEY,route_id integer REFERENCES routes(id),direction text,code text);
                CREATE TABLE stops(id serial PRIMARY KEY,name text,agency text);
                CREATE TABLE trips(id serial PRIMARY KEY,direction_id integer REFERENCES directions(id),
                    monday boolean,tuesday boolean,wednesday boolean,thursday boolean,friday boolean,
                    saturday boolean,sunday boolean,public_holiday boolean);
                CREATE TABLE stop_times(id serial PRIMARY KEY,sequence integer,departure time,arrival time,
                    stop_id integer REFERENCES stops(id),trip_id integer REFERENCES trips(id),stop_time_type text);''')
        self.repo = TimetableRepository(self.conn,compressed_comparisons=True)
        self.repo.ensure_schema()
        self.logs = []

    def connect(self, faults=False):
        conn = psycopg2.connect(self.dsn, options='-c search_path='+self.schema,
                               connection_factory=FaultConnection if faults else psycopg2.extensions.connection)
        if faults:
            def terminate():
                with self.admin.cursor() as c:
                    c.execute('SELECT pg_terminate_backend(%s)',(conn.get_backend_pid(),))
            conn.terminate = terminate
        return conn

    def tearDown(self):
        self.conn.close()
        with self.admin.cursor() as c:
            c.execute('DROP SCHEMA '+self.schema+' CASCADE')
        self.admin.close()

    def rows(self, query, args=()):
        conn=self.connect()
        try:
            with conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as c:
                c.execute(query,args)
                return [dict(r) for r in c.fetchall()] if c.description else []
        finally:
            conn.close()

    def test_atomic_compressed_evidence_and_legacy_switch(self):
        run=self.repo.start_check_run()
        source=Adapter().discover(None)[0]
        row=self.repo.upsert_discovered_source(source)
        value=Adapter().parse_pdf(source,b'pdf')
        args=dict(run_id=run,source=source,source_id=row['id'],pdf_bytes=b'pdf',pdf_sha256=sha256_bytes(b'pdf'),
                  content_sha256=content_sha256(value),extraction=value,http_etag=None,http_last_modified=None)
        first=self.repo.stage_download(**args)
        version=self.rows('SELECT * FROM timetable_source_versions')[0]
        expected=compare_extractions(None,value)
        self.assertEqual(json.loads(gzip.decompress(bytes(version['comparison_gzip']))),expected)
        self.assertNotIn('added_times',version['comparison'])
        self.assertNotIn('added_times',self.rows('SELECT details FROM timetable_source_events')[0]['details']['comparison'])
        self.assertEqual(self.repo.stage_download(**args).version_id,first.version_id)
        self.assertEqual(len(self.rows('SELECT id FROM timetable_source_versions')),1)
        # Re-stage after withdrawal with writers disabled; readers must not see
        # an obsolete compressed archive overriding the new full comparison.
        self.rows("UPDATE timetable_sources SET status='withdrawn',approved_version_id=NULL,pending_version_id=NULL")
        self.repo.compressed_comparisons=False
        self.repo.stage_download(**args)
        legacy=self.rows('SELECT comparison,comparison_gzip FROM timetable_source_versions')[0]
        self.assertIsNone(legacy['comparison_gzip'])
        self.assertTrue(legacy['comparison']['source_reappeared_after_withdrawal'])
        self.assertIn('added_times',legacy['comparison'])

    def check_disconnect(self,mode):
        original=self.repo.stage_download
        def stage(**kwargs):
            if kwargs['source'].source_key=='214A': self.conn.fault=mode
            return original(**kwargs)
        self.repo.stage_download=stage
        with self.assertRaises(psycopg2.OperationalError):
            DailyChecker(repository=self.repo,requester=FakeRequester(),adapters=[Adapter()],log=self.logs.append).run()
        run=self.rows('SELECT * FROM timetable_source_check_runs')[0]
        self.assertEqual(run['status'],'failed')
        self.assertEqual(run['sources_changed'],1)
        self.assertIn('OperationalError',run['error'])
        self.assertEqual(run['operator_results']['recovery']['source_key'],'214A')
        self.assertEqual([r['source_key'] for r in self.rows('SELECT source_key FROM timetable_sources ORDER BY id')],['103','214A'])
        committed=self.rows('SELECT * FROM timetable_source_check_results')
        self.assertEqual([r['source_key'] for r in committed],['103'])
        versions_before=self.rows('SELECT id FROM timetable_source_versions ORDER BY id')
        self.assertEqual(len(versions_before),2 if mode=='after_commit' else 1)
        fresh=TimetableRepository(self.connect(),compressed_comparisons=True)
        try:
            result=DailyChecker(repository=fresh,requester=FakeRequester(),adapters=[Adapter()]).run()
            self.assertEqual(result['status'],'succeeded')
            self.assertEqual(len(self.rows('SELECT id FROM timetable_source_versions')),3)
            self.assertEqual(self.rows('SELECT * FROM timetable_source_check_results WHERE check_run_id=%s',(run['id'],)),committed)
            self.assertEqual(self.rows('SELECT id FROM timetable_source_versions WHERE id=ANY(%s) ORDER BY id',
                ([v['id'] for v in versions_before],)),versions_before)
            terminal=self.rows('SELECT * FROM timetable_source_check_runs WHERE id=%s',(result['run_id'],))
            fresh.finalize_failed_check(result['run_id'],'late error',counts={},operator_results={},failure={})
            self.assertEqual(self.rows('SELECT * FROM timetable_source_check_runs WHERE id=%s',(result['run_id'],)),terminal)
            self.assertFalse(self.rows('SELECT * FROM trips'))
        finally:
            fresh.close()

    def test_disconnect_before_insert(self): self.check_disconnect('before_insert')
    def test_disconnect_after_insert(self): self.check_disconnect('after_insert')
    def test_disconnect_after_commit(self): self.check_disconnect('after_commit')

    def test_lock_and_reconciliation_protect_active_and_legacy_runs(self):
        legacy=self.rows('INSERT INTO timetable_source_check_runs(id) VALUES(109) RETURNING id')[0]['id']
        managed=self.repo.start_check_run()
        self.repo.record_check_result(run_id=managed,source=Adapter().discover(None)[0],
                                      outcome='changed',http_status=200)
        self.repo.record_event(event_type='source_changed_review_required',check_run_id=managed,details={})
        self.assertTrue(self.repo.acquire_check_lock())
        other=TimetableRepository(self.connect())
        try:
            result=DailyChecker(repository=other,requester=FakeRequester(),adapters=[Adapter()]).run()
            self.assertEqual(result['status'],'skipped')
            with self.assertRaisesRegex(RuntimeError,'ownership'):
                other.reconcile_running_checks()
            self.repo.release_check_lock()
            self.assertTrue(other.acquire_check_lock())
            self.assertEqual(other.reconcile_running_checks(),[managed])
            self.assertEqual(self.rows('SELECT status FROM timetable_source_check_runs WHERE id=%s',(legacy,))[0]['status'],'running')
            row=self.rows('SELECT * FROM timetable_source_check_runs WHERE id=%s',(managed,))[0]
            self.assertTrue(row['operator_results']['recovery']['counts_incomplete'])
            self.assertEqual(row['operator_results']['recovery']['staging_events'],1)
            self.assertEqual((row['sources_discovered'],row['sources_downloaded'],row['sources_changed']),(1,1,1))
        finally:
            other.close()
