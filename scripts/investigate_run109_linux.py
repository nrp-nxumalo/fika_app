"""Run the offline staging workload in isolated, memory-capped Docker Postgres.

Requires the already downloaded official postgres:18.3-bookworm image.
Never connects to production. Containers have unique names and loopback ports.
"""
import json
from pathlib import Path
import subprocess
import sys
import time
import threading
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import investigate_run109 as h

IMAGE = 'postgres:18.3-bookworm'
RESULT = {'image':IMAGE,'experiments':[]}
PORT = 55440


def docker(*args):
    return subprocess.check_output(['/usr/local/bin/docker',*args],text=True,stderr=subprocess.STDOUT).strip()


def connect(dbname='postgres', **kwargs):
    return h.psycopg2.connect(host='127.0.0.1',port=PORT,user='postgres',dbname=dbname,connect_timeout=2,**kwargs)


def metrics(container):
    result = {}
    for key in ['memory.current','memory.peak','memory.events','memory.stat']:
        text = docker('exec',container,'cat','/sys/fs/cgroup/'+key)
        result[key] = int(text) if key in ['memory.current','memory.peak'] else dict((a,int(b)) for a,b in (line.split() for line in text.splitlines()))
    return result


def experiment(label,codes,limit,ballast_mib=0):
    container='fika-run109-'+label+'-'+uuid.uuid4().hex[:8]
    record={'label':label,'codes':codes,'limit_mib':limit,'container':container,'routes':[],
            'artificial_ballast_mib':ballast_mib}
    docker('run','-d','--name',container,'--label','fika.investigation=run109',
        '--memory',str(limit)+'m','--memory-swap',str(limit)+'m',
        '-e','POSTGRES_HOST_AUTH_METHOD=trust','-p',f'127.0.0.1:{PORT}:5432',
        IMAGE,'postgres','-c','shared_buffers=64MB','-c','work_mem=1654kB',
        '-c','maintenance_work_mem=16MB','-c','max_connections=103','-c','max_wal_size=640MB')
    repo=None
    ballast=None
    ballast_thread=None
    try:
        for attempt in range(120):
            try:
                c=connect();c.close();break
            except h.psycopg2.OperationalError:
                time.sleep(.25)
        else:
            raise RuntimeError('Disposable Postgres did not become ready')
        name,repo=h.database(label)
        h.seed(repo,codes)
        repo.close()
        repo=h.TimetableRepository(connect(name,connection_factory=h.MeasuredConnection))
        run=repo.start_check_run()
        if ballast_mib:
            # Deliberately artificial concurrent allocation, not a claim about
            # Render's unknown workload. It holds memory in another backend.
            ballast=connect(name)
            ballast_pid=ballast.get_backend_pid()
            def hold():
                try:
                    with ballast.cursor() as c:
                        c.execute("DO $$ DECLARE payload text := repeat('x', %s); BEGIN PERFORM pg_sleep(120); IF length(payload)=0 THEN RAISE EXCEPTION 'empty'; END IF; END $$",(ballast_mib*1024*1024,))
                except h.psycopg2.Error:
                    pass
            ballast_thread=threading.Thread(target=hold)
            ballast_thread.start()
            observer=connect(name)
            with observer.cursor() as c:
                for _ in range(100):
                    c.execute('SELECT wait_event FROM pg_stat_activity WHERE pid=%s',(ballast_pid,))
                    if c.fetchone()[0]=='PgSleep': break
                    time.sleep(.02)
                else: raise RuntimeError('Artificial ballast not ready')
            observer.close()
        record['before']=metrics(container)
        for code in codes:
            started=time.perf_counter()
            try:
                result,elapsed=h.stage(repo,run,code)
                measurement={'route':code,'outcome':result.outcome,'stage_ms':elapsed,**repo.connection.inserts[-1]}
            except h.psycopg2.Error as exc:
                measurement={'route':code,'stage_ms':(time.perf_counter()-started)*1000,
                    'error':type(exc).__name__+': '+str(exc),'first_cursor_error':repo.connection.first_error}
                record['routes'].append(measurement)
                print(json.dumps({'label':label,**measurement}),flush=True)
                break
            record['routes'].append(measurement)
        record['after']=metrics(container)
        record['state']=json.loads(docker('inspect','--format','{{json .State}}',container))
        record['logs']=docker('logs','--tail','70',container)
        record['database']=name
    finally:
        if repo: repo.close()
        if ballast:
            try: ballast.cancel()
            except h.psycopg2.Error: pass
            ballast_thread.join(timeout=3)
            ballast.close()
        docker('stop','--time','5',container)
    RESULT['experiments'].append(record)
    (h.EVIDENCE/'linux-results.json').write_text(json.dumps(RESULT,indent=2)+'\n')
    print(json.dumps({'label':label,'limit_mib':limit,'last_route':record['routes'][-1],
                     'memory_peak':record['after']['memory.peak'],
                     'events':record['after']['memory.events']}),flush=True)


if __name__=='__main__':
    # Reuse the deployed parser and real repository methods without HTTP.
    h.connect=connect
    h.emit=lambda value: print(json.dumps(value),flush=True)
    for code in h.PREFIX+['214A']: h.parsed(code)
    if '--pressure' in sys.argv:
        RESULT=json.loads((h.EVIDENCE/'linux-results.json').read_text())
        for i in range(3):
            experiment('pressure_control_'+str(i),['103','104'],256,64)
            experiment('pressure_alone_'+str(i),['214A'],256,64)
            experiment('pressure_sequence_'+str(i),h.PREFIX+['214A'],256,64)
        experiment('pressure_larger',h.PREFIX+['214A'],512,64)
        sys.exit(0)
    for i in range(3):
        experiment('control_'+str(i),['103','104'],256)
        experiment('alone_'+str(i),['214A'],256)
        experiment('sequence_'+str(i),h.PREFIX+['214A'],256)
    for i in range(3):
        experiment('larger_'+str(i),h.PREFIX+['214A'],512)
