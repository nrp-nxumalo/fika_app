"""Read-only checks of the already-created local replay and saved Render evidence."""
import json
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import investigate_run109 as h

evidence=json.loads((h.EVIDENCE/'render-schema.json').read_text())[0]['evidence']
results=json.loads((h.EVIDENCE/'results.json').read_text())
dbname=results['experiments'][0]['database']
conn=h.connect(dbname)
checks={}
with conn, conn.cursor(cursor_factory=h.psycopg2.extras.RealDictCursor) as c:
    c.execute("""SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default,ordinal_position
      FROM information_schema.columns WHERE table_schema='public' AND table_name IN
      ('timetable_sources','timetable_source_versions','timetable_source_check_runs','timetable_source_check_results','timetable_source_events')
      ORDER BY table_name,ordinal_position""")
    checks['five_staging_table_columns_match']=list(c.fetchall())==evidence['columns']
    c.execute("""SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      AND tablename IN ('timetable_sources','timetable_source_versions') ORDER BY indexname""")
    checks['source_and_version_indexes_match']=list(c.fetchall())==sorted(evidence['indexes'],key=lambda r:r['indexname'])
    c.execute("""SELECT conrelid::regclass::text AS table_name,conname,pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid IN ('timetable_sources'::regclass,'timetable_source_versions'::regclass) ORDER BY conname""")
    checks['source_and_version_constraints_match']=list(c.fetchall())==sorted(evidence['constraints'],key=lambda r:r['conname'])
    c.execute("""SELECT tgrelid::regclass::text AS table_name,tgisinternal,pg_get_triggerdef(oid) AS definition
      FROM pg_trigger WHERE tgrelid IN ('timetable_sources'::regclass,'timetable_source_versions'::regclass)""")
    def trigger_shape(row):
        return (row['table_name'],row['tgisinternal'],row['definition'].split(' AFTER ',1)[-1])
    checks['trigger_behaviors_match']=sorted(map(trigger_shape,c.fetchall()))==sorted(map(trigger_shape,evidence['triggers']))
    c.execute("SELECT name,setting FROM pg_settings WHERE name IN ('server_version','shared_buffers','work_mem','max_connections','maintenance_work_mem','max_wal_size','statement_timeout','default_toast_compression')")
    settings={r['name']:r['setting'] for r in c.fetchall()}
conn.close()
state=json.loads((h.EVIDENCE/'render-state.json').read_text())[0]['evidence']
checks['twelve_saved_pdf_hashes_match_run109']=all(results['parsed'][r['source_key']]['pdf_sha256']==r['pdf_sha256'] for r in state['results'])
checks['214a_pdf_hash_matches_failed_sql']=results['parsed']['214A']['pdf_sha256']=='f83386edd7dd749e9f9002f32137d0685c11e864885fdfa74d8a5f465cd75d98'
checks['214a_canonical_hash_matches_failed_sql']=results['parsed']['214A']['content_sha256']=='8189d4b2df58ab3afa965afcf64232da9f020536c853d35ec864afbcd9f55f64'
print(json.dumps({'checks':checks,'native_settings':settings},indent=2))
(h.EVIDENCE/'verification.json').write_text(json.dumps({'checks':checks,'native_settings':settings},indent=2)+'\n')
assert all(checks.values()),checks
