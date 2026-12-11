const test = require('node:test');
const assert = require('node:assert/strict');
const { policySummary, evaluateTimetable, familyWinnerIds, reviewSnapshot } = require('../lib/gabsTimetablePolicy');

function version(id, { time = '06:00', date = '2026-09-01', catalogue = '004901', days = ['monday'], override = false } = {}) {
  return { id, section_id: 1, source_id: 1, timetable_number: '004901', catalogue_key: catalogue,
    content_sha256: `hash-${id}`, source_override: override, review_status: id === 1 ? 'approved' : 'pending',
    extraction: { schema_version: 1, operator: 'GABS', source_key: '004901', publication_scope: 'service_days', effective_date: date,
      routes: [{ code: '0049', name: 'A - B', directions: [{ code: '01', name: 'A - B', effective_date: date,
        services: [{ label: 'Service', service_days: days, footnotes: [], trips: [{ service_days: days, footnote_markers: [],
          times: [{ sequence: 0, stop_name: 'A', time, raw_time: time, stop_time_type: 'scheduled' },
            { sequence: 1, stop_name: 'B', time: '07:00', raw_time: '07:00', stop_time_type: 'scheduled' }] }] }] }] }] } };
}
function row(approved = version(1), pending = version(2)) {
  return { id: 1, status: 'changed_review_required', approved, pending, latest_check_run_id: 7,
    latest_check_outcome: 'changed', observed_in_check: true };
}
const evaluate = (rows, control = {}, options = {}) => evaluateTimetable(rows, control, { today: '2026-10-05', runId: 7, ...options });
const trip = v => v.extraction.routes[0].directions[0].services[0].trips[0];
// A version printing one service per comma-separated list of days.
const printed = (id, times, date = '2026-09-01') => {
  const v = version(id, { date });
  v.extraction.routes[0].directions[0].services = Object.entries(times).map(([days, time]) => {
    const service = structuredClone(version(id, { time, date, days: days.split(',') }).extraction.routes[0].directions[0].services[0]);
    return { ...service, label: days };
  });
  return v;
};
const weekday = 'monday,tuesday,wednesday,thursday,friday';

test('unchanged, clock-only and date-only revisions are eligible', () => {
  for (const [options, category] of [[{}, 'unchanged'], [{ time: '06:05' }, 'times_or_dates'], [{ date: '2026-09-14' }, 'times_or_dates']]) {
    const result = evaluate([row(version(1), version(2, options))]);
    assert.equal(result.state, 'eligible');
    assert.equal(result.automatic, true);
    assert.equal(result.category, category);
  }
});

test('reordered trip columns remain safe while trip multiplicity is retained', () => {
  const a = version(1), b = version(2, { time: '06:05' });
  const ta = structuredClone(trip(a)), tb = structuredClone(trip(b));
  ta.times[0].time = ta.times[0].raw_time = '08:00';
  tb.times[0].time = tb.times[0].raw_time = '08:05';
  a.extraction.routes[0].directions[0].services[0].trips.push(ta);
  b.extraction.routes[0].directions[0].services[0].trips.unshift(tb);
  assert.equal(evaluate([row(a, b)]).automatic, true);
  b.extraction.routes[0].directions[0].services[0].trips.pop();
  assert.equal(evaluate([row(a, b)]).category, 'structural');
});

test('stop identity, order, serving patterns, days and annotations block automation', () => {
  const mutations = [
    v => { trip(v).times[0].stop_name = 'C'; },
    v => { trip(v).times.reverse().forEach((cell, i) => { cell.sequence = i; }); },
    v => { Object.assign(trip(v).times[1], { time: null, raw_time: 'via', stop_time_type: 'via' }); },
    v => { Object.assign(trip(v).times[1], { time: null, raw_time: '--', stop_time_type: 'not_served' }); },
    v => { const s = v.extraction.routes[0].directions[0].services[0]; s.service_days = trip(v).service_days = ['tuesday']; },
    v => { v.extraction.routes[0].directions[0].services[0].footnotes = [{ marker: 'a', text: 'School days' }]; trip(v).footnote_markers = ['a']; trip(v).times[0].raw_time += 'a'; },
    v => { v.extraction.routes[0].directions[0].services[0].trips.push(structuredClone(trip(v))); },
  ];
  for (const mutate of mutations) {
    const candidate = version(2); mutate(candidate);
    assert.equal(evaluate([row(version(1), candidate)]).automatic, false);
  }
});

test('missing/regressing dates, new timetables, audits and holds require review', () => {
  for (const date of [null, '2026-08-01']) assert.equal(evaluate([row(version(1), version(2, { date }))]).state, 'needs_review');
  assert.equal(evaluate([row(null, version(2))]).state, 'needs_review');
  assert.equal(evaluate([{ ...row(), audit_review_required: true }]).automatic, false);
  assert.equal(evaluate([row()], { withdrawn: true }).state, 'withdrawn');
  assert.equal(evaluate([{ ...row(), missing_from_document: true }]).automatic, false);
});

test('future revisions become eligible on their own effective date', () => {
  const rows = [row(version(1), version(2, { date: '2026-10-06' }))];
  assert.equal(evaluate(rows).state, 'scheduled');
  assert.equal(evaluate(rows, {}, { today: '2026-10-06' }).state, 'eligible');
});

test('a revision approved in advance is scheduled and becomes the baseline for later copies', () => {
  // Version 2 adds a trip and was approved for 2026-11-02; version 1 stays live until then.
  const withExtraTrip = v => { v.extraction.routes[0].directions[0].services[0].trips.push(structuredClone(trip(version(9)))); return v; };
  const scheduled = { ...withExtraTrip(version(2, { date: '2026-11-02' })), review_status: 'approved' };
  const waiting = { ...row(scheduled, null), status: 'verified', catalogue_key: '004901', retained: [version(1)] };
  const result = evaluate([waiting]);
  assert.equal(result.state, 'scheduled');
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.current_dates, ['2026-09-01']);
  assert.deepEqual(result.scheduled_dates, ['2026-11-02']);
  assert.equal(evaluate([waiting], {}, { today: '2026-11-02' }).state, 'current');
  const twice = { ...waiting, approved: withExtraTrip(version(4, { date: '2026-11-09', time: '06:10' })), retained: [scheduled, version(1)] };
  assert.deepEqual(evaluate([twice]).scheduled_dates, ['2026-11-02', '2026-11-09']);
  // A retimed copy of the approved revision is a time change, not a new trip.
  const retimed = evaluate([{ ...waiting, pending: withExtraTrip(version(3, { date: '2026-11-02', time: '06:05' })) }]);
  assert.equal(retimed.category, 'times_or_dates');
  assert.deepEqual(retimed.reasons, []);
});

test('own-route then newest date chooses a revision; equal priority conflicts need review', () => {
  const second = row(null, { ...version(3, { time: '06:10', catalogue: '009901', date: '2026-09-14' }), source_id: 2, section_id: 2 });
  second.id = 2;
  const result = evaluate([row(version(1), version(2, { time: '06:05' })), second]);
  assert.equal(result.automatic, true);
  assert.deepEqual(result.selected_version_ids, ['2']);
  second.pending.catalogue_key = '004902';
  assert.deepEqual(evaluate([row(), second]).selected_version_ids, ['3']);
  second.pending.extraction.effective_date = '2026-09-01';
  second.pending.extraction.routes[0].directions[0].effective_date = '2026-09-01';
  assert.equal(evaluate([row(), second]).category, 'conflict');
});

test('a revision proposes only the service families it prints', () => {
  // A holiday-only PDF neither removes nor changes approved weekday service.
  const holiday = evaluate([row(printed(1, { [weekday]: '06:00' }), printed(2, { public_holiday: '08:00' }))]);
  assert.equal(holiday.category, 'new');
  assert.deepEqual(holiday.reasons, ['No approved baseline for public_holiday.']);
  assert.deepEqual(holiday.trip_changes, [{ family: 'public_holiday', before: 0, after: 1 }, { family: 'weekday', before: 1, after: 1 }]);
  // Retimed holidays are an ordinary time change once a holiday baseline exists.
  const approved = { ...row(printed(3, { public_holiday: '08:00' }), printed(4, { public_holiday: '08:30' }, '2026-09-14')),
    retained: [printed(1, { [weekday]: '06:00' })] };
  const retimed = evaluate([approved]);
  assert.equal(retimed.state, 'eligible');
  assert.equal(retimed.category, 'times_or_dates');
  assert.deepEqual(retimed.identical_version_ids, ['4']);
  // A regular PDF that stops printing holidays leaves the approved holiday service.
  const regularOnly = evaluate([row(printed(1, { [weekday]: '06:00', public_holiday: '08:00' }), printed(2, { [weekday]: '06:05' }))]);
  assert.equal(regularOnly.state, 'eligible');
  assert.deepEqual(regularOnly.families.sort(), ['public_holiday', 'weekday']);
});

test('each service family has its own preferred copy, so a newer holiday-only PDF never stands in for regular service', () => {
  const copy = (id, record, catalogue, state = 'approved') => ({ id, status: 'verified', catalogue_key: catalogue,
    [state]: { ...record, section_id: id, source_id: id, catalogue_key: catalogue } });
  const regular = copy(1, printed(1, { [weekday]: '06:00', public_holiday: '08:00' }), '004901');
  const holiday = copy(2, printed(2, { public_holiday: '08:30' }, '2026-12-16'), '004901-PH', 'pending');
  const mixed = copy(3, printed(3, { [weekday]: '06:05' }, '2026-10-01'), '009901');
  const winners = options => Object.fromEntries(familyWinnerIds([regular, holiday, mixed], options));
  assert.deepEqual(winners({ pending: true }), { weekday: '1', public_holiday: '2' });
  assert.deepEqual(winners(), { weekday: '1', public_holiday: '1' });
  // A reviewer's explicit selection outranks the own-route copy.
  mixed.approved.source_override = true;
  assert.deepEqual(winners({ pending: true }), { weekday: '3', public_holiday: '2' });
});

test('overrides cannot be replaced automatically, even by time-only changes', () => {
  assert.equal(evaluate([row(version(1, { override: true }), version(2, { time: '06:05' }))]).automatic, false);
});

test('all relevant copies must be freshly captured, including lower-priority sources', () => {
  for (const patch of [{ latest_check_run_id: 6 }, { observed_in_check: false, latest_check_outcome: 'failed' }, { document_issues: [{ error: 'boundary' }] }]) {
    assert.equal(evaluate([{ ...row(), ...patch }]).automatic, false);
  }
  // A successfully observed section can coexist with a failed sibling section.
  assert.equal(evaluate([{ ...row(), latest_check_outcome: 'failed', observed_in_check: true }]).automatic, true);
  // A holiday PDF the catalogue no longer lists keeps its approved service without blocking.
  const holiday = { ...row(version(3, { days: ['public_holiday'] }), null), id: 2, latest_check_run_id: 6,
    observed_in_check: false, latest_check_outcome: 'unchanged' };
  holiday.approved = { ...holiday.approved, section_id: 2, catalogue_key: '004901-PH', review_status: 'approved' };
  holiday.catalogue_key = '004901-PH';
  assert.equal(evaluate([row(), holiday]).automatic, true);
  assert.equal(evaluate([row(), { ...holiday, catalogue_key: '004901' }]).automatic, false);
  assert.equal(evaluate([row(), { ...holiday, pending: { ...version(4, { days: ['public_holiday'] }), section_id: 2 } }]).automatic, false);
});

test('identical copies share one decision and compact summaries give the same result', () => {
  const first = row();
  const second = { ...row(null, { ...version(3), section_id: 2 }), id: 2 };
  second.pending.content_sha256 = first.pending.content_sha256;
  const full = evaluate([first, second]);
  assert.deepEqual(full.identical_version_ids, ['2', '3']);
  for (const r of [first, second]) for (const v of [r.approved, r.pending].filter(Boolean)) {
    v.policy_summary = policySummary(v.extraction); delete v.extraction;
  }
  assert.deepEqual(evaluate([first, second]), full);
});

test('review snapshot covers baseline, membership, audit flags and persistent holds', () => {
  const rows = [row()];
  const original = reviewSnapshot(rows);
  assert.notEqual(reviewSnapshot(rows, { withdrawn: true, revision: 1 }), original);
  assert.notEqual(reviewSnapshot([...rows, { ...row(), id: 2 }]), original);
  rows[0].audit_review_required = true;
  assert.notEqual(reviewSnapshot(rows), original);
});
