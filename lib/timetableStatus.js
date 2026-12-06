const { POLICY_VERSION, policySummary, familyCopies, policyWinners } = require('./gabsTimetablePolicy');
const { priority } = require('./timetableSectionPublisher');
const { currentCapeTownDate, SERVICE_DAYS } = require('./timetablePublisher');

const STATUS_CACHE_CONTROL = 'public, max-age=300, must-revalidate';
const STATUS_CACHE_TTL_MS = 300_000;
const STATUS_RETRY_DELAY_MS = 5_000;
const FAMILY_DAYS = { weekday: SERVICE_DAYS.slice(0, 5), saturday: ['saturday'],
  sunday: ['sunday'], public_holiday: ['public_holiday'] };

function date(value) {
  if (!value) return null;
  const text = value instanceof Date
    ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
    : String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parsed = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text ? text : null;
}

// The filename dates apply only to the exact numbered section advertised by
// that filename, never to other directions embedded in the same PDF.
function gabsValidUntil(sourceUrl, timetableNumber) {
  let filename;
  try { filename = decodeURIComponent(new URL(sourceUrl).pathname.split('/').at(-1)); }
  catch { return null; }
  const match = filename.match(/_from_(\d{8})_to_(\d{8})_(\d{6})\.pdf$/i);
  if (!match || match[3] !== timetableNumber || match[2] === '99999999') return null;
  const iso = value => date(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`);
  const from = iso(match[1]), until = iso(match[2]);
  return from && until && until >= from ? until : null;
}

const PUBLISHED_SQL = `
  WITH published AS MATERIALIZED (
    SELECT d.id AS direction_id,t.timetable_service_family AS family,
      COALESCE(t.timetable_source_id,d.timetable_source_id) AS source_id,
      COALESCE(t.timetable_source_version_id,d.timetable_source_version_id) AS source_version_id,
      t.timetable_section_version_id AS section_version_id,t.timetable_effective_date AS effective_date,
      ${SERVICE_DAYS.map(day => `bool_or(t.${day}) AS ${day}`).join(',')}
    FROM directions d JOIN trips t ON t.direction_id=d.id
    GROUP BY d.id,t.timetable_service_family,COALESCE(t.timetable_source_id,d.timetable_source_id),
      COALESCE(t.timetable_source_version_id,d.timetable_source_version_id),t.timetable_section_version_id,
      t.timetable_effective_date
  )
  SELECT r.id AS route_id,r.agency,r.code,d.id AS direction_id,d.direction AS direction_name,
    d.code AS direction_code,p.family,p.source_id,p.source_version_id,p.section_version_id,
    p.effective_date,sv.source_effective_date,
    sv.source_url,src.source_key,src.section_mode,sections.timetable_number,
    section.policy_summary,
    CASE WHEN section.policy_summary->>'policy_version' IS DISTINCT FROM '${POLICY_VERSION}' THEN section.extraction END AS section_extraction,
    ${SERVICE_DAYS.map(day => `p.${day}`).join(',')}
  FROM published p JOIN directions d ON d.id=p.direction_id JOIN routes r ON r.id=d.route_id
  LEFT JOIN timetable_sources src ON src.id=p.source_id
  LEFT JOIN timetable_source_versions sv ON sv.id=p.source_version_id
  LEFT JOIN timetable_section_versions section ON section.id=p.section_version_id
  LEFT JOIN timetable_sections sections ON sections.id=section.section_id
  ORDER BY r.agency,r.code,d.id,p.family;`;

function versionJson(alias, document) {
  return `CASE WHEN ${alias}.id IS NOT NULL THEN jsonb_build_object('id',${alias}.id,
    'content_sha256',${alias}.content_sha256,'parse_error',${alias}.parse_error,
    'review_status',${alias}.review_status,'source_override',${alias}.source_override,
    'policy_summary',${alias}.policy_summary,'source_url',${document}.source_url,
    'extraction',CASE WHEN ${alias}.policy_summary->>'policy_version' IS DISTINCT FROM '${POLICY_VERSION}' THEN ${alias}.extraction END) END`;
}

const SECTIONS_SQL = `
  SELECT s.id,s.source_id,s.timetable_number,s.status,src.source_key AS catalogue_key,
    COALESCE(control.withdrawn,false) AS withdrawn,
    ${versionJson('a', 'ad')} AS approved,${versionJson('p', 'pd')} AS pending,
    COALESCE((SELECT jsonb_agg(${versionJson('r', 'rd')} ORDER BY r.id DESC) FROM timetable_section_versions r
      JOIN timetable_source_versions rd ON rd.id=r.document_version_id
      WHERE r.section_id=s.id AND r.review_status='approved' AND r.id IS DISTINCT FROM s.approved_version_id),'[]'::jsonb) AS retained
  FROM timetable_sections s JOIN timetable_sources src ON src.id=s.source_id
  LEFT JOIN timetable_section_versions a ON a.id=s.approved_version_id
  LEFT JOIN timetable_section_versions p ON p.id=s.pending_version_id
  LEFT JOIN timetable_source_versions ad ON ad.id=a.document_version_id
  LEFT JOIN timetable_source_versions pd ON pd.id=p.document_version_id
  LEFT JOIN timetable_review_controls control ON control.timetable_number=s.timetable_number
  WHERE src.section_mode AND s.timetable_number=ANY($1::text[])
  ORDER BY s.timetable_number,s.id;`;

// Hash the relevant services inside Postgres. No PDFs, full stop-time
// extractions, audit rows, or check-run histories are sent to this endpoint.
const LEGACY_SQL = `
  WITH published_versions AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS v(source_id bigint,version_id bigint)
  ), pending_sources AS MATERIALIZED (
    SELECT id,pending_version_id FROM timetable_sources
    WHERE NOT section_mode AND status<>'withdrawn' AND pending_version_id IS NOT NULL
      AND id IN (SELECT source_id FROM published_versions)
  ), document_ids AS (
    SELECT id AS source_id,pending_version_id AS version_id FROM pending_sources
    UNION
    SELECT v.source_id,v.version_id FROM published_versions v
    JOIN pending_sources src ON src.id=v.source_id
  ), documents AS MATERIALIZED (
    SELECT src.id AS source_id,src.pending_version_id,v.id,v.source_url,
      v.source_effective_date,v.extraction,v.comparison->>'parse_error' AS parse_error,v.review_status
    FROM document_ids ids JOIN pending_sources src ON src.id=ids.source_id
    JOIN timetable_source_versions v ON v.id=ids.version_id AND v.source_id=src.id
  )
  SELECT docs.source_id,docs.id AS version_id,docs.id=docs.pending_version_id AS pending,
    docs.source_url,docs.review_status,docs.parse_error,
    route->>'code' AS route_code,direction->>'code' AS direction_code,direction->>'name' AS direction_name,
    COALESCE(direction->>'effective_date',docs.extraction->>'effective_date',docs.source_effective_date::text) AS effective_date,
    fingerprints.service_day,fingerprints.fingerprint
  FROM documents docs
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(docs.extraction->'routes','[]')) route
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(route->'directions','[]')) direction
  CROSS JOIN LATERAL (
    SELECT day.value AS service_day,
      md5(jsonb_build_object('route',route->>'name','direction',direction->>'name','services',
        jsonb_agg((service-'trips') || jsonb_build_object('trips',matching.trips)
          ORDER BY service_order))::text) AS fingerprint
    FROM jsonb_array_elements(COALESCE(direction->'services','[]')) WITH ORDINALITY services(service,service_order)
    CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(service->'service_days','[]')) day(value)
    CROSS JOIN LATERAL (SELECT jsonb_agg(trip ORDER BY trip_order) AS trips
      FROM jsonb_array_elements(service->'trips') WITH ORDINALITY trips(trip,trip_order)
      WHERE COALESCE(trip->'service_days',service->'service_days') ? day.value) matching
    WHERE matching.trips IS NOT NULL
    GROUP BY day.value
  ) fingerprints;`;

function prepareSections(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.timetable_number)) groups.set(row.timetable_number, []);
    const prepare = (version, isPending) => {
      if (!version || version.parse_error || !['approved', 'pending'].includes(version.review_status)) return null;
      let summary = version.policy_summary;
      try { if (summary?.policy_version !== POLICY_VERSION) summary = policySummary(version.extraction); }
      catch { return null; }
      return { ...version, policy_summary: summary, section_id: row.id, source_id: row.source_id,
        timetable_number: row.timetable_number, catalogue_key: row.catalogue_key, isPending };
    };
    const prepared = { ...row, approved: prepare(row.approved, false), pending: prepare(row.pending, true),
      retained: row.retained.map(version => prepare(version, false)).filter(Boolean) };
    groups.get(row.timetable_number).push(prepared);
  }
  return groups;
}

function changedFamily(before, after) {
  return !before || !after || before.unchanged_sha256 !== after.unchanged_sha256
    || before.content_sha256 !== after.content_sha256 || before.structure_sha256 !== after.structure_sha256;
}

function sectionPending(rows, published, family) {
  if (!rows?.length || rows.some(row => row.withdrawn)) return null;
  let baseline = published.policy_summary;
  try { if (baseline?.policy_version !== POLICY_VERSION && published.section_extraction) baseline = policySummary(published.section_extraction); }
  catch { return null; }
  // A pending revision proposes only the families it prints. One that omits
  // this family leaves the approved trips for it in place, so it needs no notice.
  const candidates = rows.filter(row => row.status !== 'withdrawn')
    .flatMap(row => [row.pending, row.approved, ...row.retained].filter(Boolean));
  let winners;
  try { winners = [...policyWinners(candidates).values()].filter(winner => winner.family === family); }
  catch {
    // An equal-priority conflict still needs a commuter notice, but never a
    // promise about which proposed effective date will win manual review.
    const copies = (familyCopies(candidates).get(family) || []).sort((a, b) => priority(b, a));
    winners = copies.filter(copy => priority(copy, copies[0]) === 0);
  }
  const changed = winners.filter(winner => winner.record.isPending && (
    changedFamily(baseline?.families?.[family], winner.record.policy_summary.families[family])
    || date(published.effective_date || baseline?.effective_date) !== date(winner.effectiveDate)));
  if (!changed.length) return null;
  return { effective_date: winners.length > 1 ? null : date(changed[0].effectiveDate), source_url: changed[0].record.source_url };
}

// An approved revision waiting for its effective date replaces this family's
// published trips on that date, so the published timetable expires the day
// before. With several waiting, the first one to replace these trips counts.
function sectionScheduled(rows, published, family, today) {
  if (!rows?.length || rows.some(row => row.withdrawn)) return null;
  const approved = rows.filter(row => row.status !== 'withdrawn').flatMap(row => [row.approved, ...row.retained].filter(Boolean));
  const dates = [...new Set(approved.map(version => date(version.policy_summary.effective_date)))].filter(day => day > today).sort();
  for (const effectiveDate of dates) {
    let winner;
    try { winner = policyWinners(approved, { notAfter: effectiveDate }).get(family); }
    catch { return null; }
    if (!winner || String(winner.record.id) === String(published.section_version_id)) continue;
    const lastDay = new Date(`${effectiveDate}T00:00:00Z`);
    lastDay.setUTCDate(lastDay.getUTCDate() - 1);
    return { effective_date: effectiveDate, valid_until: lastDay.toISOString().slice(0, 10) };
  }
  return null;
}

function legacyPending(rows, published, day) {
  const matches = row => String(row.source_id) === String(published.source_id) && row.route_code === published.code
    && (published.direction_code ? row.direction_code === published.direction_code : row.direction_name === published.direction_name)
    && row.service_day === day;
  const before = rows.find(row => matches(row) && String(row.version_id) === String(published.source_version_id));
  const after = rows.find(row => matches(row) && row.pending && row.review_status === 'pending' && !row.parse_error);
  if (!after) {
    const replacement = rows.find(row => String(row.source_id) === String(published.source_id)
      && row.pending && row.review_status === 'pending' && !row.parse_error);
    // An absent day/direction in an otherwise parsed replacement is a service
    // removal, not evidence that the old published times remain unchanged.
    return before && replacement ? { effective_date: null, source_url: replacement.source_url } : null;
  }
  if (before && before.fingerprint === after.fingerprint && date(before.effective_date) === date(after.effective_date)) return null;
  return { effective_date: date(after.effective_date), source_url: after.source_url };
}

function buildTimetableStatus(publishedRows, sectionRows = [], legacyRows = [], { now = new Date() } = {}) {
  const today = currentCapeTownDate(now), sections = prepareSections(sectionRows), routes = new Map();
  const directionDays = new Map();
  for (const row of publishedRows) {
    const key = `${row.route_id}:${row.direction_id}`;
    if (!directionDays.has(key)) directionDays.set(key, new Set());
    for (const day of SERVICE_DAYS) if (row[day]) directionDays.get(key).add(day);
  }
  const additionsHandled = new Set();
  for (const published of publishedRows) {
    const routeKey = `${published.agency}:${published.route_id}`;
    if (!routes.has(routeKey)) routes.set(routeKey, { agency: published.agency, code: published.code,
      route_id: Number(published.route_id), directions: [] });
    const route = routes.get(routeKey);
    const number = published.timetable_number || (published.agency === 'GABS' && /^\d{2}$/.test(published.direction_code || '')
      ? `${published.code}${published.direction_code}` : null);
    const validUntil = published.agency === 'GABS' ? gabsValidUntil(published.source_url, number) : null;
    const originalDays = SERVICE_DAYS.filter(day => published[day]);
    const directionKey = `${published.route_id}:${published.direction_id}`;
    let addedDays = [];
    if (!additionsHandled.has(directionKey)) {
      additionsHandled.add(directionKey);
      const candidates = published.section_version_id
        ? (sections.get(number) || []).flatMap(row => Object.values(row.pending?.policy_summary.families || {})
          .flatMap(family => family.service_days || []))
        : legacyRows.filter(row => String(row.source_id) === String(published.source_id) && row.pending
          && row.route_code === published.code && (published.direction_code
            ? row.direction_code === published.direction_code : row.direction_name === published.direction_name))
          .map(row => row.service_day);
      addedDays = [...new Set(candidates)].filter(day => !directionDays.get(directionKey).has(day));
    }
    const days = SERVICE_DAYS.filter(day => originalDays.includes(day) || addedDays.includes(day));
    for (const day of days) {
      const family = Object.keys(FAMILY_DAYS).find(key => FAMILY_DAYS[key].includes(day));
      const pending = published.section_version_id
        ? sectionPending(sections.get(number), published, family)
        : legacyPending(legacyRows, published, day);
      const isAddition = addedDays.includes(day);
      if (isAddition && !pending) continue;
      const scheduled = !isAddition && published.section_version_id ? sectionScheduled(sections.get(number), published, family, today) : null;
      const until = isAddition ? null : [validUntil, scheduled?.valid_until].filter(Boolean).sort()[0] || null;
      const contribution = { id: Number(published.direction_id), name: published.direction_name,
        service_days: [], effective_date: isAddition ? null : date(published.effective_date || published.policy_summary?.effective_date || published.source_effective_date),
        valid_until: until, expired: Boolean(until && until < today), pending: Boolean(pending),
        pending_effective_date: pending?.effective_date || null, scheduled_effective_date: scheduled?.effective_date || null,
        official_source_url: published.source_url || null, pending_source_url: pending?.source_url || null };
      const key = JSON.stringify(contribution);
      let existing = route.directions.find(item => item.key === key);
      if (!existing) { existing = { key, value: contribution }; route.directions.push(existing); }
      if (!existing.value.service_days.includes(day)) existing.value.service_days.push(day);
    }
  }
  return { checked_at: now.toISOString(), routes: [...routes.values()].map(route => ({ ...route,
    directions: route.directions.map(item => ({ ...item.value, service_days: SERVICE_DAYS.filter(day => item.value.service_days.includes(day)) })) })) };
}

async function getTimetableStatus(database, options = {}) {
  // Read-only and sequential: stop on the first failure without leaving other
  // expensive queries running after the caller has already received a 503.
  const query = async (name, sql, values) => {
    const started = Date.now();
    try { return await database.query(sql, values); }
    catch (error) {
      error.statusQuery = name;
      error.statusQueryDurationMs = Date.now() - started;
      throw error;
    }
  };
  const published = await query('published', PUBLISHED_SQL);
  // Reuse the compact provenance we already read. Rescanning all passenger trips
  // for legacy documents multiplies work by sources; unrelated pending PDFs
  // and sections cannot affect notices for a currently published timetable.
  const numbers = [...new Set(published.rows.filter(row => row.section_version_id)
    .map(row => row.timetable_number).filter(Boolean))];
  const versions = [...new Map(published.rows.filter(row => !row.section_mode && row.source_id && row.source_version_id)
    .map(row => [`${row.source_id}:${row.source_version_id}`,
      { source_id: String(row.source_id), version_id: String(row.source_version_id) }])).values()];
  const sections = numbers.length ? await query('sections', SECTIONS_SQL, [numbers]) : { rows: [] };
  const legacy = versions.length ? await query('legacy', LEGACY_SQL, [JSON.stringify(versions)]) : { rows: [] };
  return buildTimetableStatus(published.rows, sections.rows, legacy.rows, options);
}

function createTimetableStatusHandler(database, { clock = Date.now, logger = console } = {}) {
  let cached = null;
  let pending = null;
  let lastError = null;
  let retryAt = 0;

  async function loadStatus() {
    const now = clock();
    const today = currentCapeTownDate(new Date(now));
    if (cached && cached.expiresAt > now && cached.day === today) return cached;
    if (pending) return pending;
    if (lastError && retryAt > now) throw lastError;

    pending = (async () => {
      try {
        const status = await getTimetableStatus(database, { now: new Date(now) });
        const midnight = Date.parse(`${today}T00:00:00+02:00`) + 86_400_000;
        cached = { status, day: today, expiresAt: Math.min(now + STATUS_CACHE_TTL_MS, midnight) };
        lastError = null;
        return cached;
      } catch (error) {
        lastError = error;
        retryAt = clock() + STATUS_RETRY_DELAY_MS;
        logger.error(JSON.stringify({ event: 'timetable_status_unavailable', message: error.message,
          code: error.code || null, query: error.statusQuery || null,
          queryDurationMs: error.statusQueryDurationMs ?? null,
          durationMs: clock() - now, totalCount: database.totalCount,
          idleCount: database.idleCount, waitingCount: database.waitingCount }));
        throw error;
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  return async (_req, res) => {
    try {
      const entry = await loadStatus();
      // Account for time already spent in our cache. Downstream caches must
      // not extend the evidence's five-minute freshness window.
      const maxAge = Math.max(0, Math.floor((entry.expiresAt - clock()) / 1000));
      res.set('Cache-Control', `public, max-age=${maxAge}, must-revalidate`).json(entry.status);
    } catch {
      res.set('Cache-Control', 'no-store').status(503).json({ error: 'Timetable update information is temporarily unavailable.' });
    }
  };
}

module.exports = { buildTimetableStatus, createTimetableStatusHandler, getTimetableStatus, gabsValidUntil, STATUS_CACHE_CONTROL };
