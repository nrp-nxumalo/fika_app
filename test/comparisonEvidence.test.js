const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { gzipSync } = require('node:zlib');
const { sendComparisonEvidence } = require('../lib/comparisonEvidence');
const { createTimetableReliabilityHandlers } = require('../lib/timetableReliabilityAdmin');

function response() {
  const chunks = [];
  const res = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  res.type = () => res;
  res.set = () => res;
  res.status = value => { res.statusCode = value; return res; };
  res.json = value => res.end(JSON.stringify(value));
  res.send = value => res.end(value);
  res.value = () => JSON.parse(Buffer.concat(chunks).toString());
  return res;
}

test('legacy and compressed evidence keep the same JSON envelope and full detail', async () => {
  const comparison = { has_changes: true, added_times: Array.from({ length: 5000 }, (_, i) => ({ time: '06:00', i })) };
  const envelope = { source_version_id: 4, source_key: '214A', comparison };
  for (const compressed of [false, true]) {
    const res = response();
    await sendComparisonEvidence(res, compressed ? { ...envelope, comparison: { has_changes: true } } : envelope,
      compressed ? gzipSync(JSON.stringify(comparison)) : null);
    assert.deepEqual(res.value(), envelope);
  }
});

test('corrupt archives fail the stream instead of returning a partial summary as complete evidence', async () => {
  const res = response();
  await assert.rejects(sendComparisonEvidence(res, { id: 1, comparison: {} }, Buffer.from('not gzip')));
  assert.equal(res.destroyed, true);
});

test('authenticated source and section handlers transparently return compressed comparisons', async () => {
  const detail = { added_times: [{ current_time: '06:15' }], has_changes: true };
  for (const handler of ['comparison', 'sectionComparison']) {
    for (const compressed of [false, true]) {
      const row = { id: 8, operator: 'MyCiti', source_key: '214A', extraction: { routes: [] },
        comparison: compressed ? { has_changes: true } : detail,
        comparison_gzip: compressed ? gzipSync(JSON.stringify(detail)) : null };
      const database = { async query(sql) { return { rows: sql.includes('fika_schema_versions') ? [{ version: 2 }] : [row] }; } };
      const handlers = createTimetableReliabilityHandlers({ database, username: 'reviewer', password: 'secret' });
      const res = response();
      await handlers[handler]({ params: { id: '8' }, query: {},
        get: () => `Basic ${Buffer.from('reviewer:secret').toString('base64')}` }, res);
      assert.deepEqual(res.value().comparison, detail);
      assert.equal(Object.hasOwn(res.value(), 'comparison_gzip'), false);
    }
  }
});
