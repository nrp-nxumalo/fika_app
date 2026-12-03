"""Offline run-109 investigation; only a dedicated local Unix-socket cluster.

Run from the repository root with PYTHONPATH=. .venv/bin/python
scripts/investigate_run109.py. Inputs are saved evidence, never HTTP downloads.
The database name is generated; no existing database is dropped or modified.
"""
import json
import os
from pathlib import Path
import platform
import subprocess
import threading
import time
import traceback
import uuid
import sys

import pdfplumber
import psycopg2
import psycopg2.extras
from psycopg2 import sql

from timetable_verification.adapters import DiscoveredSource, MyCitiAdapter
from timetable_verification.canonical import content_sha256, extraction_metadata, sha256_bytes
from timetable_verification.check_sources import DailyChecker
from timetable_verification.http import HttpResponse
from timetable_verification.repository import TimetableRepository

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = Path('/private/tmp/fika-run109-investigation')
PDFS = Path('/private/tmp/fika-myciti-replay-2026-12-02')
SOCKET = str(EVIDENCE)
PORT = 55439
PREFIX = ['101', '102', '103', '104', '105', '106', '107', '108', '109', '111', '113', '213']
PARSED = {}
OUTPUT = {'environment': {'python': platform.python_version(), 'platform': platform.platform(),
                         'pdfplumber': pdfplumber.__version__, 'psycopg2': psycopg2.__version__},
          'parsed': {}, 'experiments': [], 'disconnects': []}


def emit(value):
    print(json.dumps(value, default=str), flush=True)
    (EVIDENCE / 'results.json').write_text(json.dumps(OUTPUT, indent=2, default=str) + '\n')


def connect(dbname='postgres', **kwargs):
    # Explicit kwargs deliberately ignore DATABASE_URL, PGHOST and PGDATABASE.
    return psycopg2.connect(host=SOCKET, port=PORT, dbname=dbname,
                           user=os.environ.get('USER', 'njabulonxumalo'), **kwargs)


def source(code):
    return DiscoveredSource('MyCiti', code,
                            'https://www.myciti.org.za/docs/route-timetables/' + code.lower() + '-timetable.pdf')


def parsed(code):
    if code not in PARSED:
        body = (PDFS / (code.lower() + '-timetable.pdf')).read_bytes()
        started = time.perf_counter()
        extraction = MyCitiAdapter().parse_pdf(source(code), body)
        services = [s for r in extraction['routes'] for d in r['directions'] for s in d['services']]
        trips = [t for s in services for t in s['trips']]
        cells = [c for t in trips for c in t['times']]
        OUTPUT['parsed'][code] = {
            'pdf_bytes': len(body), 'pdf_sha256': sha256_bytes(body),
            'content_sha256': content_sha256(extraction), 'parse_ms': (time.perf_counter()-started)*1000,
            'extraction_json_bytes': len(psycopg2.extras.Json(extraction).dumps(extraction).encode()),
            'directions': sum(len(r['directions']) for r in extraction['routes']),
            'services': len(services), 'trips': len(trips), 'stop_time_cells': len(cells),
            'scheduled_cells': sum(c['time'] is not None for c in cells),
            'stop_rows_per_service': [len(s['trips'][0]['times']) for s in services],
        }
        PARSED[code] = body, extraction
        emit({'parsed': code, **OUTPUT['parsed'][code]})
    return PARSED[code]


class MeasureExecute:
    def execute(self, query, args=None):
        is_insert = isinstance(query, str) and query.lstrip().startswith('INSERT INTO timetable_source_versions') and args is not None and len(args) == 17
        conn = self.connection
        conn.phase = 'version_insert' if is_insert else ('event_insert' if isinstance(query,str) and 'INSERT INTO timetable_source_events' in query else 'other_sql')
        if is_insert and conn.inject == 'before_insert':
            conn.inject = None
            terminate(conn)
        started = time.perf_counter()
        try:
            result = super().execute(query, args)
        except Exception as exc:
            conn.first_error = (type(exc).__name__, str(exc), exc.pgcode)
            raise
        if is_insert:
            conn.inserts.append({'insert_ms': (time.perf_counter()-started)*1000,
                                 'sql_bytes': len(self.query),
                                 'comparison_json_bytes': len(args[14].dumps(args[14].adapted).encode())})
            if conn.inject == 'after_insert':
                conn.inject = None
                terminate(conn)
        conn.phase = 'between_sql'
        return result


class MeasuredCursor(MeasureExecute, psycopg2.extensions.cursor):
    pass


class MeasuredDictCursor(MeasureExecute, psycopg2.extras.RealDictCursor):
    pass


class MeasuredConnection(psycopg2.extensions.connection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.inserts = []
        self.inject = None
        self.first_error = None
        self.phase = 'idle'

    def cursor(self, *args, **kwargs):
        kwargs['cursor_factory'] = MeasuredDictCursor if kwargs.get('cursor_factory') == psycopg2.extras.RealDictCursor else MeasuredCursor
        return super().cursor(*args, **kwargs)

    def __exit__(self, exc_type, exc, tb):
        result = super().__exit__(exc_type, exc, tb)
        if self.inject == 'after_commit' and exc is None:
            self.inject = None
            self.close()
            raise psycopg2.OperationalError('injected lost acknowledgement after successful COMMIT')
        return result


def terminate(conn):
    admin = connect(conn.info.dbname)
    admin.autocommit = True
    with admin.cursor() as c:
        c.execute('SELECT pg_terminate_backend(%s)', (conn.get_backend_pid(),))
        assert c.fetchone()[0]
    admin.close()


BASE_SCHEMA = '''CREATE TABLE routes(id serial PRIMARY KEY,name text,code text,agency text,effective_date date);
CREATE TABLE directions(id serial PRIMARY KEY,route_id integer REFERENCES routes(id),direction text,code text);
CREATE TABLE stops(id serial PRIMARY KEY,name text,agency text);
CREATE TABLE trips(id serial PRIMARY KEY,direction_id integer REFERENCES directions(id),
 monday boolean,tuesday boolean,wednesday boolean,thursday boolean,friday boolean,
 saturday boolean,sunday boolean,public_holiday boolean);
CREATE TABLE stop_times(id serial PRIMARY KEY,sequence integer,departure time,arrival time,
 stop_id integer REFERENCES stops(id),trip_id integer REFERENCES trips(id),stop_time_type text);'''


def database(label):
    name = 'fika_run109_' + label + '_' + uuid.uuid4().hex[:8]
    admin = connect()
    admin.autocommit = True
    with admin.cursor() as c:
        c.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(name)))
    admin.close()
    conn = connect(name, connection_factory=MeasuredConnection)
    with conn:
        with conn.cursor() as c:
            c.execute(BASE_SCHEMA)
            c.execute("SET work_mem='1654kB'; SET maintenance_work_mem='16MB'")
    repo = TimetableRepository(conn)
    repo.ensure_schema()
    return name, repo


def seed(repo, codes):
    """Seed real historical canonical baselines; old PDF bytes are placeholders.

    Staging reads baseline extraction, metadata and hashes, never baseline PDF.
    Its old stored blob and all unrelated production rows are omitted explicitly.
    """
    for code in codes:
        old = json.loads((EVIDENCE / ('baseline-' + code + '.json')).read_text())
        row = repo.upsert_discovered_source(source(code), parser_version=old['parser_version'])
        meta = extraction_metadata(old['extraction'])
        with repo.connection:
            with repo.connection.cursor() as c:
                c.execute('''INSERT INTO timetable_source_versions(source_id,pdf_sha256,content_sha256,
                    source_url,parser_version,import_version,extraction,pdf_bytes,pdf_size_bytes,
                    route_name,direction_names,service_day_coverage,review_status)
                    VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'approved') RETURNING id''',
                    (row['id'],old['pdf_sha256'],old['content_sha256'],source(code).url,
                     old['parser_version'],old['import_version'],psycopg2.extras.Json(old['extraction']),
                     b'baseline-pdf-not-replayed',24,meta['route_name'],meta['direction_names'],meta['service_day_coverage']))
                vid = c.fetchone()[0]
                c.execute('''UPDATE timetable_sources SET approved_version_id=%s,status='verified',
                    current_pdf_sha256=%s,current_content_sha256=%s WHERE id=%s''',
                    (vid,old['pdf_sha256'],old['content_sha256'],row['id']))
        pending = next(x for x in json.loads((EVIDENCE / 'pre-run-latest.json').read_text()) if x['source_key']==code)
        assert pending['extraction'].get('parse_error')
        with repo.connection:
            with repo.connection.cursor() as c:
                c.execute('''INSERT INTO timetable_source_versions(source_id,previous_version_id,pdf_sha256,content_sha256,
                    source_url,parser_version,import_version,extraction,pdf_bytes,pdf_size_bytes)
                    VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id''',
                    (row['id'],vid,pending['pdf_sha256'],pending['content_sha256'],source(code).url,
                     pending['parser_version'],pending['import_version'],psycopg2.extras.Json(pending['extraction']),
                     parsed(code)[0],len(parsed(code)[0])))
                pending_id = c.fetchone()[0]
                c.execute('''UPDATE timetable_sources SET pending_version_id=%s,status='changed_review_required',
                    current_pdf_sha256=%s,current_content_sha256=%s WHERE id=%s''',
                    (pending_id,pending['pdf_sha256'],pending['content_sha256'],row['id']))
    repo.connection.inserts.clear()


class Memory:
    def __init__(self, conn):
        self.conn = conn
        self.pid = conn.get_backend_pid()
        self.parent = int((EVIDENCE / 'pgdata/postmaster.pid').read_text().splitlines()[0])
        self.samples = []
        self.stop = threading.Event()

    def sample(self):
        output = subprocess.check_output(['ps','-axo','pid=,ppid=,rss='], text=True)
        rows = [list(map(int,line.split())) for line in output.splitlines()]
        cluster = [r for r in rows if r[0] == self.parent or r[1] == self.parent]
        backend = next((r[2] for r in rows if r[0] == self.pid), 0)
        self.samples.append((time.perf_counter(),backend,sum(r[2] for r in cluster),self.conn.phase))

    def loop(self):
        while not self.stop.wait(.005):
            self.sample()

    def __enter__(self):
        self.sample()
        self.thread = threading.Thread(target=self.loop)
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.stop.set()
        self.thread.join()
        self.sample()

    def result(self):
        return {'samples': len(self.samples), 'backend_rss_before_kib': self.samples[0][1],
                'backend_rss_peak_kib': max(x[1] for x in self.samples),
                'backend_rss_after_kib': self.samples[-1][1],
                'cluster_rss_sum_peak_kib': max(x[2] for x in self.samples),
                'rss_peak_by_phase_kib': {phase:max(x[1] for x in self.samples if x[3]==phase) for phase in {x[3] for x in self.samples}},
                'rss_samples': self.samples,
                'max_sample_gap_ms': max((b[0]-a[0])*1000 for a,b in zip(self.samples,self.samples[1:]))}


def stage(repo, run, code):
    body, extraction = parsed(code)
    row = repo.upsert_discovered_source(source(code),parser_version=MyCitiAdapter.parser_version)
    started = time.perf_counter()
    result = repo.stage_download(run_id=run,source=source(code),source_id=row['id'],pdf_bytes=body,
        pdf_sha256=sha256_bytes(body),content_sha256=content_sha256(extraction),extraction=extraction,
        http_etag=None,http_last_modified=None,parser_version=MyCitiAdapter.parser_version)
    return result, (time.perf_counter()-started)*1000


def experiment(label, codes):
    name, repo = database(label)
    seed(repo,codes)
    repo.close()
    repo = TimetableRepository(connect(name, connection_factory=MeasuredConnection))
    run = repo.start_check_run()
    for code in codes:
        parsed(code)
        with Memory(repo.connection) as memory:
            result, elapsed = stage(repo,run,code)
        measurement = {'scenario': label,'database':name,'route':code,'outcome':result.outcome,
                       'stage_ms': elapsed,**repo.connection.inserts[-1],**memory.result()}
        OUTPUT['experiments'].append(measurement)
        emit(measurement)
    repo.close()


class OfflineAdapter(MyCitiAdapter):
    def discover(self, requester):
        return [source(k) for k in ['103','214A','104']]

    def parse_pdf(self, src, body):
        return parsed(src.source_key)[1]


class OfflineRequester:
    def __init__(self):
        self.requests = []

    def get_pdf(self, url, referer=None):
        code = Path(url).stem.replace('-timetable','').upper()
        self.requests.append(code)
        return HttpResponse(url,200,{},parsed(code)[0],1)


def snapshot(dbname):
    conn = connect(dbname)
    with conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as c:
        c.execute('''SELECT s.source_key,v.id,v.content_sha256,v.review_status,
                    s.approved_version_id,s.pending_version_id
                    FROM timetable_sources s JOIN timetable_source_versions v ON v.source_id=s.id ORDER BY s.source_key,v.id''')
        versions = [dict(r) for r in c.fetchall()]
        c.execute('SELECT id,status,error FROM timetable_source_check_runs ORDER BY id')
        runs = [dict(r) for r in c.fetchall()]
        c.execute('SELECT id,source_key,outcome FROM timetable_source_check_results ORDER BY id')
        results = [dict(r) for r in c.fetchall()]
        c.execute('SELECT count(*) AS n FROM trips')
        trips = c.fetchone()['n']
    conn.close()
    return {'versions':versions,'runs':runs,'results':results,'published_trips':trips}


def disconnect(mode):
    name, repo = database(mode)
    seed(repo,['103','214A','104'])
    repo.close()
    repo = TimetableRepository(connect(name, connection_factory=MeasuredConnection))
    logs = []
    requester = OfflineRequester()
    original_stage = repo.stage_download

    def inject(**kwargs):
        if kwargs['source'].source_key == '214A':
            repo.connection.inject = mode
        return original_stage(**kwargs)

    repo.stage_download = inject
    try:
        DailyChecker(repository=repo,requester=requester,adapters=[OfflineAdapter()],log=logs.append).run()
        raise AssertionError('Expected a database disconnect')
    except psycopg2.Error as exc:
        error = traceback.format_exc()
        raised = type(exc).__name__ + ': ' + str(exc)
    before = snapshot(name)
    fresh = TimetableRepository(connect(name))
    fresh.fail_running_check(1,error)
    # Replaying into a NEW run leaves committed old run results untouched.
    new_run = fresh.start_check_run()
    replay = []
    for code in ['103','214A','104']:
        result,_ = stage(fresh,new_run,code)
        fresh.record_check_result(run_id=new_run,source=source(code),source_id=result.source_id,
                                  outcome=result.outcome,http_status=200)
        replay.append({'route':code,'version_id':result.version_id,'outcome':result.outcome})
    after = snapshot(name)
    again,_ = stage(fresh,new_run,'214A')
    assert snapshot(name) == after, 'Repeat staging changed immutable state or result rows'
    assert before['results'] == [r for r in after['results'] if r['id'] <= len(before['results'])]
    assert sum(v['source_key']=='214A' for v in after['versions']) == 3
    assert after['runs'][0]['status'] == 'failed'
    # Conditional finalization must not clobber an already terminal run.
    fresh.fail_running_check(1,'must not overwrite original failure')
    assert snapshot(name)['runs'][0] == after['runs'][0]
    # Version identity is idempotent; check-result recording is append-only.
    # Demonstrate why a retry should use a new run instead of replaying run 109.
    original_results = snapshot(name)['results']
    fresh.record_check_result(run_id=new_run,source=source('103'),
        source_id=fresh.upsert_discovered_source(source('103'))['id'],outcome='unchanged',http_status=200)
    duplicate_results = snapshot(name)['results']
    assert duplicate_results[:-1] == original_results
    assert len(duplicate_results) == len(original_results) + 1
    item = {'mode':mode,'database':name,'first_cursor_error':repo.connection.first_error,
            'raised':raised,'traceback':error,'requests':requester.requests,'logs':logs,
            'before':before,'after':after,'replay':replay,'repeat_outcome':again.outcome,
            'same_run_result_retry_adds_duplicate':True}
    OUTPUT['disconnects'].append(item)
    emit({'disconnect':mode,'first_cursor_error':item['first_cursor_error'],'raised':raised,
          'requests':requester.requests,'events':[x['event'] for x in logs],'replay':replay})
    fresh.close()
    repo.close()


if __name__ == '__main__':
    if '--disconnects-only' in sys.argv:
        OUTPUT=json.loads((EVIDENCE/'results.json').read_text())
        OUTPUT['disconnects']=[]
        for mode in ['before_insert','after_insert','after_commit']:
            disconnect(mode)
        emit({'done':True})
        sys.exit(0)
    for code in PREFIX + ['214A']:
        parsed(code)
    for code in ['103','104','214A']:
        for repetition in range(3):
            experiment('alone_' + code.lower() + '_' + str(repetition),[code])
    for repetition in range(3):
        experiment('sequence_' + str(repetition),PREFIX + ['214A'])
    for mode in ['before_insert','after_insert','after_commit']:
        disconnect(mode)
    emit({'done':True})
