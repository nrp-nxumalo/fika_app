const test = require('node:test');
const assert = require('node:assert/strict');
const { alignServices, renderComparison, unifyParts } = require('../lib/timetableComparison');

const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
// Each trip departs at `start` minutes and reaches each later stop five minutes apart.
function service(stops, starts) {
  return { label: 'MONDAYS TO FRIDAYS', service_days: ['monday'], footnotes: [], trips: starts.map(start => ({
    footnote_markers: [], times: stops.map((stop_name, sequence) => ({ sequence, stop_name,
      time: clock(start + sequence * 5), raw_time: clock(start + sequence * 5), stop_time_type: 'scheduled' })) })) };
}
const shape = alignment => alignment.columns.map(({ a, b, state }) => [a, b, state]);
const meta = (id, review_status, live) => ({ id, review_status, live, effective_date: '2026-12-01', captured_at: '2026-12-04 03:20',
  approved_at: '2026-11-01 09:00', approved_by: 'reviewer', pdf_version_id: id, pages: [], label_key: '103' });
// The default view, without the "show all trips" request.
function render(before, after) {
  const part = { route_code: '103', direction_name: 'To Gardens', label: 'MONDAYS TO FRIDAYS' };
  return renderComparison({ kind: 'source', id: '2', against: null, before: meta(1, 'approved', true), after: meta(2, 'pending', false),
    parts: [{ before: part, after: part, state: 'changed' }], partIndex: 0, view: 'data',
    services: { before, after }, alignment: alignServices(before, after) }, { escapeHtml: value => String(value) });
}

test('one inserted trip is one added column, not a cascade of changed trips', () => {
  const stops = ['Civic Centre', 'Gardens', 'Oranjezicht'];
  const alignment = alignServices(service(stops, [360, 375, 390]), service(stops, [360, 367, 378, 390]));
  assert.deepEqual(shape(alignment), [[0, 0, 'same'], [null, 1, 'added'], [1, 2, 'changed'], [2, 3, 'same']]);
  assert.deepEqual([...alignment.columns[2].changedRows], [0, 1, 2]);
  assert.deepEqual(alignment.counts, { same: 2, changed: 1, added: 1, removed: 0, times: 3, stops_added: 0, stops_removed: 0 });
});

test('identical trips anchor the alignment when the first trip is dropped and a late one added', () => {
  const stops = ['A', 'B', 'C'];
  assert.deepEqual(shape(alignServices(service(stops, [360, 375, 390]), service(stops, [375, 390, 405]))),
    [[0, null, 'removed'], [1, 0, 'same'], [2, 1, 'same'], [null, 2, 'added']]);
});

test('a renamed stop becomes a removed and an added row while unchanged times stay unchanged', () => {
  const alignment = alignServices(service(['A', 'Bellville', 'C'], [360, 420]),
    service(['A', 'Bellville Interchange', 'C'], [360, 420]));
  assert.deepEqual(alignment.rows, [{ a: 0, b: 0 }, { a: 1, b: null }, { a: null, b: 1 }, { a: 2, b: 2 }]);
  assert.deepEqual(shape(alignment), [[0, 0, 'same'], [1, 1, 'same']]);
  assert.equal(alignment.counts.stops_added, 1);
  assert.equal(alignment.counts.stops_removed, 1);
});

test('services are matched by direction and days, so a renamed service is not compared with another', () => {
  const part = (label, digest) => ({ route_code: '103', direction_name: 'To Gardens', label, digest });
  const parts = unifyParts([part('SATURDAYS', 'x'), part('SUNDAYS', 'y')], [part('SATURDAYS', 'z'), part('SUNDAYS AND PUBLIC HOLIDAYS', 'y')]);
  assert.deepEqual(parts.map(p => [p.before?.label || null, p.after?.label || null, p.state]),
    [['SATURDAYS', 'SATURDAYS', 'changed'], [null, 'SUNDAYS AND PUBLIC HOLIDAYS', 'added'], ['SUNDAYS', null, 'removed']]);
});

test('each side shows its own time and names the other version for highlighted cells', () => {
  const stops = ['A', 'B'];
  const html = render(service(stops, [360]), service(stops, [363]));
  const [current, incoming] = html.split('<section class="pane">').slice(1, 3);
  assert.match(current, /Current timetable · live on Fika/);
  assert.match(current, /<td class="x" title="New: 06:03">06:00<\/td>/);
  assert.match(incoming, /New incoming timetable/);
  assert.match(incoming, /<td class="x" title="Current: 06:00">06:03<\/td>/);
});

test('when stops change, the default view keeps every trip so a time at a renamed stop is not hidden', () => {
  const before = service(['A', 'Bellville', 'C'], [360, 420, 480]);
  const after = service(['A', 'Bellville Interchange', 'C'], [360, 420, 483]);
  Object.assign(after.trips[1].times[1], { time: '07:25', raw_time: '07:25' });
  // Trip 2 matches on the shared stops A and C, so it counts as unchanged.
  assert.deepEqual(shape(alignServices(before, after)), [[0, 0, 'same'], [1, 1, 'same'], [2, 2, 'changed']]);
  const html = render(before, after);
  assert.match(html, />07:25</);
  assert.match(html, /2 trips unchanged at the stops both versions share/);
  assert.doesNotMatch(html, /Show all 3 trips/);
});
