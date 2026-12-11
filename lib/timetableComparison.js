// Side-by-side review of two timetable versions. Only compact part metadata and
// the one selected direction/service leave PostgreSQL, so even very large
// timetables are compared without loading whole extractions into Node.
const { loadTimetableStates } = require('./gabsTimetableWorkflow');
const { familyWinnerIds } = require('./gabsTimetablePolicy');
const { compareSectionCopies } = require('./timetableSectionReview');
const { SERVICE_FAMILY_DAYS, currentCapeTownDate } = require('./timetablePublisher');

const TABLES = { source: 'timetable_source_versions', section: 'timetable_section_versions' };
const MAX_ALIGNMENT_PAIRS = 250_000;
const MAX_PAIR_MINUTES = 20;
const REVIEW_PATH = '/admin/timetable-reliability';

class ComparisonError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const local = column => `to_char(${column} AT TIME ZONE 'Africa/Johannesburg','YYYY-MM-DD HH24:MI')`;
const VERSION_SQL = {
  source: `SELECT v.id,v.source_id,v.previous_version_id,v.review_status,v.source_effective_date::text AS effective_date,
      ${local('v.first_downloaded_at')} AS captured_at,${local('v.approved_at')} AS approved_at,v.approved_by,
      v.id AS pdf_version_id,'{}'::int[] AS pages,s.source_key AS label_key,(s.approved_version_id=v.id) AS live
    FROM timetable_source_versions v JOIN timetable_sources s ON s.id=v.source_id WHERE v.id=$1;`,
  section: `SELECT v.id,v.previous_version_id,v.review_status,v.extraction->>'effective_date' AS effective_date,
      ${local('d.first_downloaded_at')} AS captured_at,${local('v.approved_at')} AS approved_at,v.approved_by,
      v.document_version_id AS pdf_version_id,v.source_pages AS pages,sec.timetable_number,src.source_key AS label_key,
      CASE WHEN v.review_status='approved' AND v.published_at IS NULL THEN v.publish_on::text END AS publish_on
    FROM timetable_section_versions v JOIN timetable_sections sec ON sec.id=v.section_id
    JOIN timetable_sources src ON src.id=sec.source_id JOIN timetable_source_versions d ON d.id=v.document_version_id
    WHERE v.id=$1;`,
};

const partsSql = table => `SELECT v.id,r.i AS ri,d.i AS di,s.i AS si,r.v->>'code' AS route_code,
    d.v->>'name' AS direction_name,s.v->>'label' AS label,s.v->'service_days' AS service_days,
    jsonb_array_length(s.v->'trips') AS trip_count,md5(s.v::text) AS digest
  FROM ${table} v
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(v.extraction->'routes','[]'::jsonb)) WITH ORDINALITY r(v,i)
  CROSS JOIN LATERAL jsonb_array_elements(r.v->'directions') WITH ORDINALITY d(v,i)
  CROSS JOIN LATERAL jsonb_array_elements(d.v->'services') WITH ORDINALITY s(v,i)
  WHERE v.id=ANY($1::bigint[]) ORDER BY v.id,r.i,d.i,s.i;`;

const normalStop = name => String(name ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-ZA');

function lcs(first, second, equal) {
  const m = first.length, n = second.length;
  const table = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) {
    table[i][j] = equal(first[i], second[j]) ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  }
  const pairs = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (equal(first[i], second[j])) pairs.push({ a: i++, b: j++ });
    else if (table[i + 1][j] >= table[i][j + 1]) pairs.push({ a: i++, b: null });
    else pairs.push({ a: null, b: j++ });
  }
  while (i < m) pairs.push({ a: i++, b: null });
  while (j < n) pairs.push({ a: null, b: j++ });
  return pairs;
}

function minutes(cell) {
  if (cell?.stop_time_type !== 'scheduled' || !/^\d{2}:\d{2}$/.test(cell.time || '')) return null;
  return Number(cell.time.slice(0, 2)) * 60 + Number(cell.time.slice(3));
}

const sameCell = (x, y) => x?.raw_time === y?.raw_time && x?.stop_time_type === y?.stop_time_type && x?.time === y?.time;

// Identical trips anchor the alignment; nearby retimed trips pair as changed.
// This keeps one inserted trip from making every later trip look different.
function pairScore(first, second, common) {
  if (first.signature === second.signature) return 3;
  let count = 0, total = 0;
  for (const row of common) {
    const x = first.minutes[row], y = second.minutes[row];
    if (x == null || y == null) continue;
    const difference = Math.abs(x - y);
    total += Math.min(difference, 1440 - difference);
    count += 1;
  }
  if (!count) return -1;
  const mean = total / count;
  return mean <= MAX_PAIR_MINUTES ? 2 - mean / MAX_PAIR_MINUTES : -1;
}

function alignTrips(first, second, common) {
  const m = first.length, n = second.length;
  if (m * n > MAX_ALIGNMENT_PAIRS) {
    return Array.from({ length: Math.max(m, n) }, (_, index) => ({ a: index < m ? index : null, b: index < n ? index : null }));
  }
  const score = new Float64Array(m * n);
  for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) score[i * n + j] = pairScore(first[i], second[j], common);
  const width = n + 1;
  const best = new Float64Array((m + 1) * width);
  for (let i = m; i >= 0; i--) for (let j = n; j >= 0; j--) {
    if (i === m && j === n) continue;
    let value = -Infinity;
    if (i < m) value = best[(i + 1) * width + j];
    if (j < n) value = Math.max(value, best[i * width + j + 1]);
    if (i < m && j < n && score[i * n + j] > 0) value = Math.max(value, score[i * n + j] + best[(i + 1) * width + j + 1]);
    best[i * width + j] = value;
  }
  const pairs = [];
  let i = 0, j = 0;
  while (i < m || j < n) {
    const here = best[i * width + j];
    if (i < m && j < n && score[i * n + j] > 0 && here === score[i * n + j] + best[(i + 1) * width + j + 1]) pairs.push({ a: i++, b: j++ });
    else if (i < m && here === best[(i + 1) * width + j]) pairs.push({ a: i++, b: null });
    else pairs.push({ a: null, b: j++ });
  }
  return pairs;
}

function alignServices(before, after) {
  const stops = service => (service?.trips?.[0]?.times || []).map(cell => cell.stop_name);
  const rows = lcs(stops(before), stops(after), (x, y) => normalStop(x) === normalStop(y));
  const common = rows.flatMap((row, index) => row.a != null && row.b != null ? [index] : []);
  const vectors = (service, side) => (service?.trips || []).map(trip => {
    const cells = rows.map(row => row[side] == null ? null : trip.times[row[side]]);
    return { cells, minutes: cells.map(minutes), markers: (trip.footnote_markers || []).join(','),
      signature: JSON.stringify([trip.footnote_markers || [], common.map(row => [cells[row].raw_time, cells[row].stop_time_type, cells[row].time])]) };
  });
  const first = vectors(before, 'a'), second = vectors(after, 'b');
  const counts = { same: 0, changed: 0, added: 0, removed: 0, times: 0,
    stops_added: rows.filter(row => row.a == null).length, stops_removed: rows.filter(row => row.b == null).length };
  const columns = alignTrips(first, second, common).map(pair => {
    let column;
    if (pair.a == null) column = { ...pair, state: 'added' };
    else if (pair.b == null) column = { ...pair, state: 'removed' };
    else {
      const changedRows = new Set(common.filter(row => !sameCell(first[pair.a].cells[row], second[pair.b].cells[row])));
      counts.times += changedRows.size;
      column = { ...pair, changedRows, markersChanged: first[pair.a].markers !== second[pair.b].markers,
        state: first[pair.a].signature === second[pair.b].signature ? 'same' : 'changed' };
    }
    counts[column.state] += 1;
    return column;
  });
  return { rows, columns, counts };
}

function unifyParts(beforeParts, afterParts, keyOf = part => [part.route_code, part.direction_name, part.label]) {
  const keyed = parts => {
    const seen = new Map();
    return parts.map(part => {
      const base = keyOf(part).join('\u0000');
      seen.set(base, (seen.get(base) || 0) + 1);
      return [`${base}\u0000${seen.get(base)}`, part];
    });
  };
  const before = new Map(keyed(beforeParts));
  const parts = keyed(afterParts).map(([key, after]) => {
    const match = before.get(key) || null;
    before.delete(key);
    return { before: match, after, state: !match ? 'added' : match.digest === after.digest ? 'same' : 'changed' };
  });
  for (const match of before.values()) parts.push({ before: match, after: null, state: 'removed' });
  return parts;
}

async function readVersion(database, kind, id) {
  return (await database.query(VERSION_SQL[kind], [id])).rows[0] || null;
}

// The section version supplying each service family of a timetable, ranked
// across every catalogue PDF as the publisher ranks them. `current` is what the
// review policy compares a pending revision with, including an approval waiting
// for its effective date; `live` is what passengers see today; `preferred` is
// the copy each family publishes from once pending revisions are approved.
async function familyBaselines(database, number) {
  const [state] = await loadTimetableStates(database, { number });
  const rows = state?.rows || [];
  return { current: familyWinnerIds(rows), live: familyWinnerIds(rows, { notAfter: currentCapeTownDate() }),
    preferred: familyWinnerIds(rows, { pending: true }) };
}

const familiesOf = days => Object.keys(SERVICE_FAMILY_DAYS)
  .filter(family => SERVICE_FAMILY_DAYS[family].some(day => (days || []).includes(day)));

// Cell differences between a section copy and the preferred copy of each
// service day it prints: one entry per other copy, comparing only those services.
async function preferredCopyDifferences(database, version) {
  const { preferred } = await familyBaselines(database, version.extraction.source_key);
  const services = extraction => extraction.routes[0].directions[0].services;
  const keyOf = service => familiesOf(service.service_days).join();
  const shownBy = new Map();
  for (const service of services(version.extraction)) {
    const families = familiesOf(service.service_days);
    const copy = preferred.get(families[0]);
    if (copy && copy !== String(version.id) && families.every(family => preferred.get(family) === copy)) {
      shownBy.set(copy, [...(shownBy.get(copy) || []), keyOf(service)]);
    }
  }
  const only = (extraction, shown) => ({ ...extraction, routes: [{ ...extraction.routes[0], directions: [{
    ...extraction.routes[0].directions[0], services: services(extraction).filter(service => shown.includes(keyOf(service))) }] }] });
  const differences = [];
  for (const [copy, shown] of shownBy) {
    const { rows } = await database.query('SELECT extraction FROM timetable_section_versions WHERE id=$1;', [copy]);
    differences.push({ against_section_version_id: Number(copy), service_families: shown,
      ...compareSectionCopies(only(rows[0].extraction, shown), only(version.extraction, shown)) });
  }
  return differences;
}

async function readService(database, table, part) {
  const path = ['routes', part.ri - 1, 'directions', part.di - 1, 'services', part.si - 1].map(String);
  return (await database.query(`SELECT extraction #> $2::text[] AS service FROM ${table} WHERE id=$1;`, [part.id, path])).rows[0]?.service || null;
}

async function readComparison(database, { kind, id, against = null, part = null, view = 'data', all = false }) {
  const table = TABLES[kind];
  if (!table) throw new ComparisonError('Unknown comparison.');
  if (against && (kind !== 'section' || against !== 'preferred')) throw new ComparisonError('Unknown comparison.');
  const after = await readVersion(database, kind, id);
  if (!after) throw new ComparisonError('Timetable version not found.', 404);
  const baselines = kind === 'section' ? await familyBaselines(database, after.timetable_number) : null;
  // A section revision replaces only the service families it prints, so each is
  // compared with that family's copy from whichever catalogue PDF supplies it:
  // a pending revision with the copy the review policy compares it with, and any
  // copy, on request, with the preferred copy each family publishes from.
  const baseline = against ? baselines.preferred : after.review_status === 'pending' ? baselines?.current : null;
  const supplies = (versionId, p) => p.families.length > 0 && p.families.every(family => baseline.get(family) === String(versionId));
  let before = null;
  const beforeIds = baseline ? [...new Set(baseline.values())].filter(versionId => versionId !== String(after.id)) : [];
  if (!baseline && after.previous_version_id) {
    before = await readVersion(database, kind, after.previous_version_id);
    if (before) beforeIds.push(before.id);
  }
  const { rows } = await database.query(partsSql(table), [[after.id, ...beforeIds]]);
  const ofVersion = id => rows.filter(row => String(row.id) === String(id)).map(row => ({ ...row,
    ri: Number(row.ri), di: Number(row.di), si: Number(row.si), trip_count: Number(row.trip_count), families: familiesOf(row.service_days) }));
  const beforeParts = beforeIds.flatMap(versionId => ofVersion(versionId).filter(p => !baseline || supplies(versionId, p)));
  // A section holds one direction, so its services match by the service days they replace.
  // Services the copy supplies itself have nothing to be compared with.
  const parts = unifyParts(beforeParts, ofVersion(after.id), kind === 'section' ? p => p.families : undefined)
    .filter(p => !baseline || (p.state !== 'removed' && !supplies(after.id, p.after)));
  const partIndex = part != null && part < parts.length ? part : Math.max(0, parts.findIndex(p => p.state !== 'same'));
  const selected = parts[partIndex];
  if (baseline) {
    // An unparsed revision prints no known services: show this PDF's previous
    // revision or, for a new catalogue PDF, the newest approved copy.
    const beforeId = selected ? selected.before?.id : !against && (after.previous_version_id || [...beforeIds].sort((a, b) => b - a)[0]);
    if (beforeId) before = await readVersion(database, kind, beforeId);
  }
  if (baselines) {
    // A section copy is live when passengers see the services shown from it.
    const shown = selected && (selected.after || selected.before).families;
    for (const meta of [before, after].filter(Boolean)) {
      meta.live = [...baselines.live].some(([family, versionId]) => versionId === String(meta.id) && (!shown || shown.includes(family)));
    }
  }
  const services = { before: null, after: null };
  for (const side of ['before', 'after']) if (selected?.[side]) services[side] = await readService(database, table, selected[side]);
  const alignment = services.before && services.after ? alignServices(services.before, services.after) : null;
  return { kind, id: String(after.id), against: against ? String(against) : null, before, after, parts, partIndex,
    services, alignment, all, view: parts.length ? view : 'pdf', hasCurrent: beforeIds.length > 0 };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const display = cell => cell.raw_time || cell.time || '–';

function paneTitle(meta, side, explicit) {
  if (explicit) return side === 'before' ? `Preferred copy · catalogue ${meta.label_key}` : `This copy · catalogue ${meta.label_key}`;
  if (meta.review_status === 'pending') return 'New incoming timetable';
  if (meta.live) return 'Current timetable · live on Fika';
  if (meta.publish_on) return 'Scheduled timetable · not live yet';
  return side === 'before' ? 'Previous approved timetable' : 'Selected timetable version';
}

function paneDetails(meta, e, explicit) {
  // The two sides of a timetable section can come from different catalogue PDFs.
  const catalogue = meta.timetable_number && !explicit ? `Catalogue PDF ${e(meta.label_key)} · ` : '';
  const effective = `${catalogue}Effective ${e(meta.effective_date || 'date not stated')}`;
  if (meta.review_status === 'pending') return `${effective} · captured ${e(meta.captured_at || 'unknown')} · not published yet`;
  const approved = `approved ${e(meta.approved_at || 'unknown')}${meta.approved_by ? ` by ${e(meta.approved_by)}` : ''}`;
  if (meta.live) return `${effective} · ${approved} · passengers see this now`;
  if (meta.publish_on) return `${effective} · ${approved} · publishes on ${e(meta.publish_on)}`;
  return `${effective} · ${e(meta.review_status)}`;
}

const pdfUrl = (meta, embedded = false) => `${REVIEW_PATH}/versions/${Number(meta.pdf_version_id)}/pdf#page=${Number(meta.pages?.[0] || 1)}${embedded ? '&navpanes=0&view=FitH' : ''}`;

function paneHeader(meta, side, data, e) {
  const tone = meta.review_status === 'pending' ? 'incoming' : 'current';
  return `<header class="${tone}"><strong>${e(paneTitle(meta, side, Boolean(data.against)))}</strong>
    <small>${paneDetails(meta, e, Boolean(data.against))}</small>
    <a href="${e(pdfUrl(meta))}" target="_blank" rel="noopener">Open this PDF in a new tab ↗</a></header>`;
}

function renderGrid(services, alignment, side, e) {
  const key = side === 'before' ? 'a' : 'b', otherKey = side === 'before' ? 'b' : 'a';
  const service = services[side], other = services[side === 'before' ? 'after' : 'before'];
  const columns = alignment ? alignment.columns : service.trips.map((_, index) => ({ [key]: index, state: 'same' }));
  const rows = alignment ? alignment.rows : service.trips[0].times.map((_, index) => ({ [key]: index }));
  const classes = { same: 's', changed: 'c', added: 'a', removed: 'r' };
  const otherLabel = side === 'before' ? 'New' : 'Current';
  const colgroup = `<colgroup><col class="stop-col">${columns.map(column =>
    `<col class="${column[key] == null ? 'g' : classes[column.state]}">`).join('')}</colgroup>`;
  const head = `<thead><tr><th class="stop" scope="col">Stop / trip</th>${columns.map(column => {
    if (column[key] == null) return '<th></th>';
    const markers = (service.trips[column[key]].footnote_markers || []).join('');
    return `<th scope="col"${column.markersChanged ? ' class="x"' : ''}>${column[key] + 1}${markers ? `<sup>${e(markers)}</sup>` : ''}</th>`;
  }).join('')}</tr></thead>`;
  const body = rows.map((row, rowIndex) => {
    if (row[key] == null) return `<tr class="g"><th class="stop"></th>${'<td></td>'.repeat(columns.length)}</tr>`;
    const name = service.trips[0].times[row[key]].stop_name;
    const rowClass = alignment && row[otherKey] == null ? (side === 'before' ? ' class="r"' : ' class="a"') : '';
    return `<tr${rowClass}><th class="stop" scope="row" title="${e(name)}">${e(name)}</th>${columns.map(column => {
      if (column[key] == null) return '<td></td>';
      const cell = service.trips[column[key]].times[row[key]];
      if (!column.changedRows?.has(rowIndex)) return `<td>${e(display(cell))}</td>`;
      const was = other.trips[column[otherKey]].times[row[otherKey]];
      return `<td class="x" title="${otherLabel}: ${e(display(was))}">${e(display(cell))}</td>`;
    }).join('')}</tr>`;
  }).join('');
  return `<div class="grid-scroll" tabindex="0"><table class="tt">${colgroup}${head}<tbody>${body}</tbody></table></div>`;
}

function serviceNotes(service, other, e) {
  const days = (service.service_days || []).join(', ').replaceAll('_', ' ');
  const daysChanged = other && JSON.stringify(other.service_days || []) !== JSON.stringify(service.service_days || []);
  const footnotes = (service.footnotes || []).map(note => {
    const changed = other && !(other.footnotes || []).some(item => item.marker === note.marker && item.text === note.text);
    return `<li${changed ? ' class="x"' : ''}><strong>${e(note.marker)}</strong> ${e(note.text)}</li>`;
  }).join('');
  return `<p class="service-days${daysChanged ? ' x' : ''}">Operates: ${e(days || 'not stated')}</p>${footnotes ? `<ul class="footnotes">${footnotes}</ul>` : ''}`;
}

function partLabel(part, multipleRoutes) {
  const source = part.after || part.before;
  return `${multipleRoutes ? `${source.route_code} · ` : ''}${source.direction_name} · ${source.label}`;
}

function renderComparison(data, { escapeHtml: e }) {
  const base = `${REVIEW_PATH}/compare/${data.kind}/${Number(data.id)}`;
  const url = changes => `${base}?${new URLSearchParams({ ...(data.against ? { against: data.against } : {}), ...changes })}`;
  const multipleRoutes = new Set(data.parts.map(part => (part.after || part.before).route_code)).size > 1;
  const badges = { same: 'No changes', changed: 'Changed', added: 'New', removed: 'Removed' };
  const partButtons = data.parts.map((part, index) => `<button type="button" data-compare-load="${e(url({ part: String(index) }))}"
    aria-pressed="${index === data.partIndex}">${e(partLabel(part, multipleRoutes))} <span class="badge ${part.state}">${badges[part.state]}</span></button>`).join('');
  const selected = data.parts[data.partIndex];
  const { services } = data;
  let { alignment } = data;
  // Unchanged trips are rendered only on request, so large timetables stay light in the browser.
  // Trips are matched on the stops both versions share, so when stops were added or
  // removed every trip is shown: a time at such a stop may differ in an "unchanged" trip.
  const differences = alignment ? alignment.counts.changed + alignment.counts.added + alignment.counts.removed : 0;
  const stopsChanged = Boolean(alignment && (alignment.counts.stops_added || alignment.counts.stops_removed));
  const differencesOnly = differences > 0 && !data.all && !stopsChanged;
  if (differencesOnly) alignment = { ...alignment, columns: alignment.columns.filter(column => column.state !== 'same') };
  let summary = '';
  let panes;
  const missing = (title, text) => `<section class="pane"><header class="current"><strong>${title}</strong></header><p class="pane-empty">${text}</p></section>`;
  if (!data.parts.length) {
    panes = '<p class="pane-empty">No parsed timetable data is available for these versions. Compare the source PDFs instead.</p>';
  } else {
    const pane = side => {
      const meta = data[side];
      if (!meta) return data.hasCurrent
        ? missing('Current timetable', 'This direction and service day is not in the current timetable. It is new.')
        : missing('No current timetable', 'This is the first version of this timetable. Everything on the right is new.');
      if (!services[side]) return `<section class="pane">${paneHeader(meta, side, data, e)}<p class="pane-empty">${side === 'before'
        ? 'This direction and service day is not in the current timetable. It is new.'
        : 'This direction and service day is not in the new timetable. Publishing removes it.'}</p></section>`;
      return `<section class="pane">${paneHeader(meta, side, data, e)}${renderGrid(services, alignment, side, e)}
        ${serviceNotes(services[side], services[side === 'before' ? 'after' : 'before'], e)}</section>`;
    };
    panes = `<div class="compare-panes">${pane('before')}${pane('after')}</div>`;
    if (alignment) {
      const c = alignment.counts;
      const facts = [c.changed && `${plural(c.changed, 'trip')} retimed (${plural(c.times, 'time')} highlighted)`,
        c.added && `${plural(c.added, 'trip')} added`, c.removed && `${plural(c.removed, 'trip')} removed`,
        c.stops_added && `${plural(c.stops_added, 'stop')} added`, c.stops_removed && `${plural(c.stops_removed, 'stop')} removed`].filter(Boolean);
      const total = data.alignment.columns.length;
      const toggle = !differences || !c.same || stopsChanged ? '' : differencesOnly
        ? `<span class="muted">Showing the ${plural(differences, 'trip')} with differences.</span> <button type="button" class="secondary" data-compare-load="${e(url({ part: String(data.partIndex), all: '1' }))}">Show all ${total} trips</button>`
        : `<button type="button" class="secondary" data-compare-load="${e(url({ part: String(data.partIndex) }))}">Only show the ${plural(differences, 'trip')} with differences</button>`;
      summary = `<p class="compare-summary"><strong>${e(facts.join(' · ') || 'No trip or stop differences')}</strong> · ${plural(c.same, 'trip')} unchanged${stopsChanged ? ' at the stops both versions share' : ''} ${toggle}</p>
        <p class="legend"><span class="key x">Changed time</span><span class="key a">Added trip or stop</span><span class="key r">Removed trip or stop</span><span class="key g">Not in this version</span> Hover a highlighted time to see the other version's value. Both sides scroll together.</p>`;
    } else if (selected && services.after && !data.before) {
      summary = `<p class="compare-summary"><strong>${plural(services.after.trips.length, 'trip')} in the new timetable</strong></p>`;
    }
  }
  const pdfPane = side => {
    const meta = data[side];
    if (!meta) return missing('No current timetable PDF', data.hasCurrent
      ? 'This direction and service day is not in the current timetable.' : 'There is no earlier PDF for this timetable.');
    return `<section class="pane">${paneHeader(meta, side, data, e)}<iframe data-src="${e(pdfUrl(meta, true))}" title="${e(paneTitle(meta, side, Boolean(data.against)))} PDF"></iframe></section>`;
  };
  return `<div class="compare" data-view="${data.view === 'pdf' ? 'pdf' : 'data'}">
    <div class="compare-bar"><strong>Side-by-side comparison</strong>
      <div class="compare-views" role="tablist" aria-label="Comparison view">
        <button type="button" role="tab" data-compare-view="data"${data.parts.length ? '' : ' disabled'}>Timetable data</button>
        <button type="button" role="tab" data-compare-view="pdf">Source PDFs</button></div>
      <button type="button" class="secondary" data-compare-close>Close comparison</button></div>
    ${partButtons ? `<div class="compare-parts" role="group" aria-label="Direction and service days">${partButtons}</div>` : ''}
    <div class="compare-data">${summary}${panes}</div>
    <div class="compare-pdf" hidden><div class="compare-panes">${pdfPane('before')}${pdfPane('after')}</div></div>
  </div>`;
}

module.exports = { ComparisonError, alignServices, preferredCopyDifferences, readComparison, renderComparison, unifyParts };
