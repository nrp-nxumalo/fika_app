"""Validate the memory fix using saved PDFs, never network/production data.

Default: offline hash/evidence parity then isolated 256 MiB Docker trials.
--offline-only: no database or Docker access. --diff-memory MODE: child probe.
"""
import gzip
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import sys
import tracemalloc

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from timetable_verification.adapters import MyCitiAdapter, DiscoveredSource
from timetable_verification.canonical import canonical_json_bytes, content_sha256
from timetable_verification.comparison_storage import prepare_comparison
from timetable_verification.diff import compare_extractions

import investigate_run109_linux as linux

INPUT=Path('/private/tmp/fika-run109-investigation')
OUTPUT=Path('/private/tmp/fika-memory-implementation')
PDFS=Path('/private/tmp/fika-myciti-replay-2026-12-02')


def emit(value):
    print(json.dumps(value),flush=True)


def diff_memory(mode):
    old=json.loads((INPUT/'baseline-214A.json').read_text())['extraction']
    new=json.loads((PDFS/'214A-canonical.json').read_text())
    tracemalloc.start()
    if mode=='legacy':
        value=compare_extractions(old,new)
        encoded=json.dumps(value).encode()
        size=len(encoded)
    else:
        summary,evidence=prepare_comparison(old,new,compressed=True)
        encoded=evidence.archive(summary)
        size=len(encoded)
    _,peak=tracemalloc.get_traced_memory()
    emit({'mode':mode,'python_alloc_peak_bytes':peak,'serialized_bytes':size,
          'process_max_rss':resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
          'rss_unit':'bytes' if sys.platform=='darwin' else 'KiB'})


def offline():
    OUTPUT.mkdir(exist_ok=True)
    rows=[]
    saved_pdfs=sorted(PDFS.glob('*-timetable.pdf'))
    assert len(saved_pdfs)==42, 'Expected all 42 saved MyCiTi PDFs'
    for pdf in saved_pdfs:
        code=pdf.stem.removesuffix('-timetable').upper()
        old_current=json.loads((PDFS/(code+'-canonical.json')).read_text())
        body=pdf.read_bytes()
        parsed=MyCitiAdapter().parse_pdf(DiscoveredSource('MyCiti',code,
            'https://offline.test/'+pdf.name),body)
        assert parsed==old_current,code
        row={'code':code,'canonical_sha256':content_sha256(parsed),'pdf_sha256':hashlib.sha256(body).hexdigest()}
        assert row['canonical_sha256']==hashlib.sha256(canonical_json_bytes(old_current)).hexdigest(),code
        baseline=INPUT/('baseline-'+code+'.json')
        if baseline.exists():
            previous=json.loads(baseline.read_text())['extraction']
            expected=compare_extractions(previous,parsed)
            summary,evidence=prepare_comparison(previous,parsed,compressed=True)
            archive=evidence.archive(summary)
            assert json.loads(gzip.decompress(archive))==expected,code
            row.update(summary_bytes=len(json.dumps(summary).encode()),gzip_bytes=len(archive),detail_bytes=evidence.uncompressed_bytes)
            if code=='214A':
                assert row['summary_bytes']<4096 and row['gzip_bytes']<512*1024
                assert row['canonical_sha256']=='8189d4b2df58ab3afa965afcf64232da9f020536c853d35ec864afbcd9f55f64'
        rows.append(row)
        emit(row)
        del parsed,old_current,body
    assert sum('gzip_bytes' in row for row in rows)==13, 'Expected all 13 historical comparisons'
    probes=[]
    for mode in ['legacy','compressed']:
        probes.append(json.loads(subprocess.check_output([sys.executable,__file__,'--diff-memory',mode],text=True)))
    assert probes[1]['python_alloc_peak_bytes'] < probes[0]['python_alloc_peak_bytes']*.5
    report={'routes':rows,'comparison_memory':probes}
    (OUTPUT/'offline-results.json').write_text(json.dumps(report,indent=2)+'\n')
    emit({'offline_routes':len(rows),'comparison_memory':probes})


if __name__=='__main__':
    if '--diff-memory' in sys.argv:
        diff_memory(sys.argv[-1]);sys.exit(0)
    offline()
    if '--offline-only' in sys.argv: sys.exit(0)
    # Keep original investigation results intact. All mutations below concern
    # uniquely named local containers created by the existing guarded harness.
    for path in INPUT.glob('baseline-*.json'): shutil.copyfile(path,OUTPUT/path.name)
    shutil.copyfile(INPUT/'pre-run-latest.json',OUTPUT/'pre-run-latest.json')
    linux.h.EVIDENCE=OUTPUT
    linux.h.emit=emit
    linux.h.connect=linux.connect
    os.environ['TIMETABLE_COMPRESSED_COMPARISONS']='1'
    for code in linux.h.PREFIX+['214A']: linux.h.parsed(code)
    for repetition in range(3):
        for label,codes,ballast in [
            ('fixed_control',['103','104'],0),('fixed_alone',['214A'],0),
            ('fixed_sequence',linux.h.PREFIX+['214A'],0),
            ('fixed_pressure_alone',['214A'],64),
            ('fixed_pressure_sequence',linux.h.PREFIX+['214A'],64),
        ]:
            linux.experiment(label+'_'+str(repetition),codes,256,ballast)
            experiment=linux.RESULT['experiments'][-1]
            assert len(experiment['routes'])==len(codes)
            assert all('error' not in row for row in experiment['routes'])
            assert experiment['after']['memory.events']['oom_kill']==0
            if not ballast and '214A' in codes:
                assert experiment['after']['memory.peak'] < 224*1024*1024
    emit({'passed_linux_experiments':len(linux.RESULT['experiments'])})
