const { sendComparisonEvidence } = require('./comparisonEvidence');
const { readAdminReviewPage } = require('./timetableAdminPageData');
const { compareSectionCopies, readSectionReviewIndex } = require('./timetableSectionReview');
const { renderSectionReviews } = require('./renderTimetableSections');
const { ComparisonError, readComparison, renderComparison } = require('./timetableComparison');
const { buildReviewQueues, renderFilters, renderPagination, reviewReturnUrl } = require('./reliabilityReviewQueue');
const { enqueuePublications } = require('./timetablePublicationJobs');
const crypto = require('crypto');
const { isAuthorized, parseBasicAuthorization } = require('./adminSearchPerformance');
const { ensureTimetableReliabilitySchema } = require('./timetableReliabilitySchema');
const {
  isUnchangedComparison,
} = require('./timetablePublisher');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function secureEqual(first, second) {
  const firstBuffer = Buffer.from(String(first || ''));
  const secondBuffer = Buffer.from(String(second || ''));
  return firstBuffer.length === secondBuffer.length && crypto.timingSafeEqual(firstBuffer, secondBuffer);
}

function actionToken(secret, action, identifier) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`${action}:${identifier}`)
    .digest('hex');
}

function formatDate(value) {
  if (!value) return 'Not recorded';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return String(value);
    const year = String(value.getFullYear()).padStart(4, '0');
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

function formatDateTime(value) {
  if (!value) return 'Not recorded';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function johannesburgDate(value = new Date()) {
  const parts = new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value);
  const dateParts = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
}

function statusLabel(status) {
  return {
    verified: 'Verified',
    changed_review_required: 'Changed / review required',
    withdrawn: 'Withdrawn',
  }[status] || status;
}

function comparisonSummary(comparison) {
  const value = comparison && typeof comparison === 'object' ? comparison : {};
  if (value.parse_error) {
    return `<strong class="parse-error">Parser failed; publication is blocked.</strong><br>${escapeHtml(String(value.parse_error).slice(0, 1000))}`;
  }
  const before = value.previous_scheduled_departure_count ?? value.previous_departure_count ?? value.before_count ?? value.old_count;
  const after = value.current_scheduled_departure_count ?? value.candidate_departure_count ?? value.current_departure_count ?? value.after_count ?? value.new_count;
  const changed = value.changed_time_count ?? value.changed_times?.length ?? 0;
  const added = value.added_time_count ?? value.added_departure_count ?? value.added_times?.length ?? 0;
  const removed = value.removed_time_count ?? value.removed_departure_count ?? value.removed_times?.length ?? 0;
  const structuralChanges = Object.entries(value.structural_changes || {})
    .filter(([, change]) => change && change.changed === true)
    .map(([category]) => category.replaceAll('_', ' '));

  if (before == null && after == null) {
    return '<span class="muted">No approved baseline yet.</span>';
  }

  const structuralSummary = structuralChanges.length
    ? `; <strong>structural changes: ${escapeHtml(structuralChanges.join(', '))}</strong>`
    : '';
  return `${escapeHtml(before ?? '—')} → ${escapeHtml(after ?? '—')} departures; ` +
    `${escapeHtml(changed)} changed, ${escapeHtml(added)} added, ${escapeHtml(removed)} removed` +
    structuralSummary;
}

function isPendingVersionEffective(source, today = johannesburgDate()) {
  if (!source.pending_source_effective_date) return true;
  const effectiveDate = formatDate(source.pending_source_effective_date);
  return /^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) && effectiveDate <= today;
}

function getBulkUnchangedCandidates(sources, today = johannesburgDate()) {
  return sources
    .filter((source) => (
      !source.section_mode && source.pending_version_id &&
      source.pending_pdf_sha256 &&
      isPendingVersionEffective(source, today) &&
      isUnchangedComparison(source.pending_comparison)
    ))
    .map((source) => ({
      sourceId: Number(source.id),
      versionId: Number(source.pending_version_id),
      pdfSha256: source.pending_pdf_sha256,
    }))
    .sort((first, second) => first.sourceId - second.sourceId);
}

// Golden Arrow timetables re-captured with identical content wait as eligible
// updates when automatic publishing is off; the snapshot pins the reviewed copies.
function getBulkUnchangedTimetables(groups) {
  return groups
    .filter(group => group.decision?.state === 'eligible' && group.decision.category === 'unchanged')
    .map(group => ({ number: group.timetable_number, snapshot: group.decision.snapshot }))
    .sort((first, second) => first.number.localeCompare(second.number));
}

function bulkApprovalIdentifier(candidates, timetables = []) {
  return JSON.stringify([
    ...candidates.map((candidate) => [candidate.sourceId, candidate.versionId, candidate.pdfSha256]),
    ...timetables.map((timetable) => [timetable.number, timetable.snapshot]),
  ]);
}

// The daily check publishes approvals in advance that the publication worker missed.
function renderScheduledPublication(result) {
  const published = result?.published?.length || 0;
  const failed = result?.failed?.length || 0;
  if (!published && !failed && !result?.error) return '';
  return `<br><small>Approved in advance: ${escapeHtml(published)} published by this check${failed ? ` · ${escapeHtml(failed)} failed (${escapeHtml(result.failed.join(', '))})` : ''}${result.error ? ' · publisher failed' : ''}</small>`;
}

function sourceReviewState(source, today) {
  if (source.section_mode) return 'sections';
  if (!source.pending_version_id) return 'current';
  if (source.pending_comparison?.parse_error) return 'blocked';
  return isPendingVersionEffective(source, today) ? 'ready' : 'future';
}

// One action covers every unchanged candidate matching the filters, across all pages.
function renderUnchangedBulk(sources, groups, password, returnField, filtered) {
  const candidates = getBulkUnchangedCandidates(sources);
  const timetables = getBulkUnchangedTimetables(groups);
  const count = candidates.length + timetables.length;
  if (!count) return '';
  const byId = new Map(sources.map(source => [Number(source.id), source]));
  const byNumber = new Map(groups.map(group => [group.timetable_number, group]));
  return `<section id="unchanged" class="bulk-action" data-review-item><div class="bulk-text">
    <h2>Unchanged timetables (${count})</h2>
    <p>${count === 1 ? 'This timetable was' : `These ${count} timetables were`} captured again with exactly the same trips, times, stops and
      operating days as the live version${filtered ? ', matching the current filters' : ''}. Publishing keeps the new PDF as evidence; passengers see no change.</p>
    <details><summary>Show ${count === 1 ? 'the timetable' : `all ${count} timetables`}</summary><p>${candidates.map(candidate => {
      const source = byId.get(candidate.sourceId);
      return `${escapeHtml(source.operator || '')} ${escapeHtml(source.source_key)}${source.route_name ? ` · ${escapeHtml(source.route_name)}` : ''}`;
    }).concat(timetables.map(timetable => {
      const group = byNumber.get(timetable.number);
      const direction = group.copies?.find(copy => copy.direction_name)?.direction_name || group.route_name;
      return `Golden Arrow timetable ${escapeHtml(timetable.number)}${direction ? ` · ${escapeHtml(direction)}` : ''}`;
    })).join('<br>')}</p></details></div>
    <form class="publish-form" method="post" action="/admin/timetable-reliability/sources/bulk-approve-unchanged"
      data-done="All ${count} unchanged timetable${count === 1 ? ' is' : 's are'} published.">
    ${returnField}<input type="hidden" name="candidate_ids" value="${escapeHtml(JSON.stringify(candidates.map(candidate => candidate.sourceId)))}">
    <input type="hidden" name="timetable_numbers" value="${escapeHtml(JSON.stringify(timetables.map(timetable => timetable.number)))}">
    <input type="hidden" name="token" value="${actionToken(password, 'bulk-approve-unchanged', bulkApprovalIdentifier(candidates, timetables))}">
    <label>Review note (optional)<input name="note" maxlength="500" value="unchanged"></label>
    <button class="approve" type="submit">Approve and publish ${count === 1 ? 'the unchanged timetable' : `all ${count} unchanged timetables`}</button>
  </form></section>`;
}

const compareUrl = (kind, id, view) => `/admin/timetable-reliability/compare/${kind}/${Number(id)}${view ? `?view=${view}` : ''}`;
function compareButtons(kind, id, { data = true, label = 'Compare current and new side by side' } = {}) {
  return `<div class="compare-actions">${data ? `<button type="button" class="secondary" aria-expanded="false" data-compare="${compareUrl(kind, id)}">${label}</button>` : ''}
    <button type="button" class="secondary" aria-expanded="false" data-compare="${compareUrl(kind, id, 'pdf')}">Compare PDFs side by side</button></div>`;
}

function renderSources(sources, password, returnField = '') {
  if (!sources.length) {
    return '<p class="empty">No sources match these filters.</p>';
  }

  const today = johannesburgDate();
  const operatorLink = url => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener" title="The operator's own link. It may already point to a newer PDF than the one captured here.">Operator website ↗</a>`;
  return `<div class="table-wrap"><table>
    <thead><tr><th>Source</th><th>Coverage</th><th>Fingerprint / versions</th><th>Review</th><th>Actions</th></tr></thead>
    <tbody>${sources.map((source) => {
      if (source.section_mode) return `<tr><td><strong>${escapeHtml(source.operator)} ${escapeHtml(source.source_key)}</strong><br>${escapeHtml(source.route_name)}</td><td colspan="4">Document evidence · review the individual <a href="#sections">timetable sections</a> below.
        <p>${operatorLink(source.official_source_url)} · Downloaded ${escapeHtml(formatDateTime(source.last_downloaded_at))}</p>
        ${source.latest_check_error ? `<p class="parse-error">Latest document check: ${escapeHtml(source.latest_check_error)}</p>` : ''}
        ${(source.document_issues || []).map(issue => `<p class="parse-error">${escapeHtml(issue.error)}</p>`).join('')}</td></tr>`;
      const approveIdentifier = `${source.id}:${source.pending_version_id || ''}:${source.pending_pdf_sha256 || ''}`;
      const withdrawIdentifier = `${source.id}:${source.approved_version_id || ''}:${source.pending_version_id || ''}`;
      const parseFailed = Boolean(source.pending_comparison?.parse_error);
      const pendingNotEffective = Boolean(source.pending_version_id) && !isPendingVersionEffective(source, today);
      const pdfLink = (id, label) => `<a href="/admin/timetable-reliability/versions/${Number(id)}/pdf" target="_blank" rel="noopener">${label} ↗</a>`;
      return `<tr data-review-item>
        <td><strong>${escapeHtml(source.operator)} ${escapeHtml(source.source_key)}</strong><br>${escapeHtml(source.route_name || 'Route not parsed')}<br>${operatorLink(source.official_source_url)}<br><span class="status ${escapeHtml(source.status)}" data-item-status>${escapeHtml(statusLabel(source.status))}</span></td>
        <td>${escapeHtml((source.direction_names || []).join(' · ') || 'Not parsed')}<br><small>${escapeHtml((source.service_day_coverage || []).join(', ') || 'No days parsed')}</small><br><small>Effective ${escapeHtml(formatDate(source.source_effective_date))}</small></td>
        <td><code title="${escapeHtml(source.current_pdf_sha256 || '')}">${escapeHtml((source.current_pdf_sha256 || 'Not downloaded').slice(0, 16))}${source.current_pdf_sha256 ? '…' : ''}</code><br><small>${escapeHtml(source.parser_version)} / ${escapeHtml(source.import_version)}</small><br><small>Downloaded ${escapeHtml(formatDateTime(source.last_downloaded_at))}</small></td>
        <td>${source.pending_version_id ? `${comparisonSummary(source.pending_comparison)}
          ${compareButtons('source', source.pending_version_id, { data: !parseFailed })}
          <small>${source.approved_version_id ? `${pdfLink(source.approved_version_id, 'Current live PDF')} · ` : ''}${pdfLink(source.pending_version_id, 'New incoming PDF')} (${escapeHtml(source.pending_pdf_size_bytes)} bytes)
          · <a href="/admin/timetable-reliability/versions/${Number(source.pending_version_id)}/comparison" target="_blank" rel="noopener">Raw comparison data (JSON)</a></small>` : '<span class="muted">No pending version.</span>'}</td>
        <td>
          ${source.pending_version_id && !parseFailed ? `<form class="publish-form" method="post" action="/admin/timetable-reliability/sources/${Number(source.id)}/approve" data-done="Published. Fika now shows the new timetable." data-done-label="${statusLabel('verified')}" data-done-status="verified">${returnField}<input type="hidden" name="version_id" value="${Number(source.pending_version_id)}"><input type="hidden" name="token" value="${actionToken(password, 'approve', approveIdentifier)}"><label>Review note (optional)<input name="note" maxlength="500"></label><button class="approve" type="submit"${pendingNotEffective ? ` disabled title="Available from ${escapeHtml(formatDate(source.pending_source_effective_date))}"` : ''}>Approve and publish</button>${pendingNotEffective ? `<p class="muted">Cannot publish before its effective date, ${escapeHtml(formatDate(source.pending_source_effective_date))}.</p>` : ''}</form>` : ''}
          ${parseFailed ? '<p class="parse-error">Fix and version the parser, then run the daily check again. This PDF cannot be published.</p>' : ''}
          ${source.status !== 'withdrawn' ? `<form class="publish-form" method="post" action="/admin/timetable-reliability/sources/${Number(source.id)}/withdraw" data-done="Withdrawn. The timetable is no longer published." data-done-label="${statusLabel('withdrawn')}" data-done-status="withdrawn">${returnField}<input type="hidden" name="token" value="${actionToken(password, 'withdraw', withdrawIdentifier)}"><label>Withdrawal evidence<input name="note" required maxlength="500"></label><button class="danger" type="submit">Mark withdrawn and unpublish</button></form>` : ''}
        </td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

function renderAudit(audit, samples, password, returnField = '') {
  if (!audit) {
    return '<p class="empty">No weekly audit plan exists yet. The daily checker creates one per ISO week after approved sources are available.</p>';
  }

  const token = actionToken(password, 'audit', audit.id);
  return `
    <p><strong>Week ${escapeHtml(formatDate(audit.audit_week))}</strong> · ${escapeHtml(audit.sampled_count)} samples · status ${escapeHtml(audit.status)}</p>
    ${audit.citation_text ? `<p class="audit-result">${escapeHtml(audit.citation_text)}</p>` : ''}
    <form method="post" action="/admin/timetable-reliability/audits/${Number(audit.id)}">
      ${returnField}
      <input type="hidden" name="token" value="${token}">
      <div class="table-wrap"><table><thead><tr><th>PDF</th><th>Entry to compare</th><th>Kind</th><th>Result</th></tr></thead><tbody>
      ${samples.map((sample) => `<tr>
        <td><a href="/admin/timetable-reliability/versions/${Number(sample.source_version_id)}/pdf">${escapeHtml(sample.operator)} ${escapeHtml(sample.source_key)}</a><br><code>${escapeHtml((sample.pdf_sha256 || '').slice(0, 12))}…</code></td>
        <td><strong>${escapeHtml(sample.route_code)} ${escapeHtml(sample.route_name)}</strong><br>${escapeHtml(sample.direction_name)} · ${escapeHtml(sample.service_day)}<br>${escapeHtml(sample.stop_name)}: <strong>${escapeHtml(sample.expected_departure)}</strong>${(sample.footnote_markers || []).length ? ` · footnote ${escapeHtml(sample.footnote_markers.join(','))}` : ''}</td>
        <td>${escapeHtml(sample.sample_kind.replaceAll('_', ' '))}</td>
        <td><select name="sample_${Number(sample.id)}"><option value="">Not checked</option><option value="match"${sample.matched === true ? ' selected' : ''}>Matches PDF</option><option value="mismatch"${sample.matched === false ? ' selected' : ''}>Does not match</option></select></td>
      </tr>`).join('')}
      </tbody></table></div>
      <label>Audit notes<textarea name="notes" maxlength="2000">${escapeHtml(audit.notes || '')}</textarea></label>
      <button class="approve" type="submit">Save audit results</button>
    </form>`;
}

const PAGE_STYLE = `[hidden]{display:none!important}:root{font-family:Inter,system-ui,sans-serif;color:#17211b;background:#f4f2ed}body{margin:0;padding:24px}main{max-width:1600px;margin:auto}section{background:#fff;border-radius:12px;box-shadow:0 2px 10px #17211b0d;margin:18px 0;padding:18px}.review-filters{display:flex;align-items:end;gap:12px;flex-wrap:wrap}.review-filters label{margin:0}.search-filter{flex:1;min-width:220px}.pagination{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:16px 0;font-size:14px}.pagination div{display:flex;gap:12px;align-items:center}.pagination [aria-disabled]{color:#647067}.section-review{border-top:1px solid #e2e6e3;padding:12px 0}.section-copy{border-left:3px solid #e2e6e3;margin:12px 0;padding:0 14px}.section-copy form{max-width:600px}.metrics{display:flex;gap:12px;flex-wrap:wrap}.metric{background:#eef3ef;border-radius:8px;padding:10px 14px}
.bulk-action{align-items:end;background:#eef3ef;display:flex;flex-wrap:wrap;gap:18px;justify-content:space-between}.bulk-action h2{margin:0 0 6px}.bulk-action p{margin:6px 0}.bulk-text{flex:1;min-width:300px;max-width:900px}.bulk-action form{display:flex;align-items:end;gap:10px;flex-wrap:wrap}.bulk-action label{margin:0;min-width:240px}
.table-wrap{overflow:auto}table{border-collapse:collapse;font-size:13px;width:100%}th,td{border-bottom:1px solid #e2e6e3;padding:9px;text-align:left;vertical-align:top}th{white-space:nowrap}td form{border-top:1px solid #eee;margin-top:8px;padding-top:8px}label{display:grid;font-size:12px;gap:4px;margin:6px 0}input,select,textarea{border:1px solid #abb7af;border-radius:5px;padding:7px}textarea{min-height:60px}button{border:0;border-radius:6px;color:white;cursor:pointer;font-weight:700;padding:8px 11px}button:disabled{background:#9ba39e;color:#eef0ef;cursor:not-allowed}button:focus-visible,a:focus-visible,.grid-scroll:focus-visible{outline:3px solid #12643d;outline-offset:2px}.approve{background:#12643d}.danger{background:#9b2d2d}.secondary{background:#fff;border:1px solid #12643d;color:#12643d}.parse-error{color:#9b2d2d}.status{border-radius:999px;display:inline-block;font-size:11px;font-weight:700;margin-top:5px;padding:3px 7px}.status.verified{background:#e4f5ea;color:#17683d}.status.changed_review_required{background:#fff1c9;color:#805b00}.status.withdrawn{background:#fbe4e4;color:#8e2525}.muted,.empty{color:#647067}pre{max-height:280px;overflow:auto;white-space:pre-wrap;width:420px}.audit-result{font-size:20px;font-weight:800}
.compare-actions{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}.compare-actions button{font-size:13px}.compare-row>td{background:#f4f6f5;padding:0 0 12px}.decided .compare-actions,.decided form,.decided details:has(>form){display:none}
.job-status{background:#eef3ef;border-radius:6px;font-weight:600;margin:8px 0;padding:8px 10px}.job-status.done{background:#e4f5ea;color:#17683d}.job-status.failed{background:#fbe4e4;color:#8e2525}.job-banner{padding:8px 18px}
.compare{background:#fbfcfb;border:2px solid #12643d;border-radius:10px;margin:12px 0;padding:12px;text-align:left;white-space:normal}.compare-bar{align-items:center;display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between}.compare-views{display:flex;gap:4px}.compare-views button{background:#eef3ef;color:#17211b}.compare-views button[aria-selected=true]{background:#17211b;color:#fff}
.compare-parts{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}.compare-parts button{background:#fff;border:1px solid #abb7af;color:#17211b;font-weight:600}.compare-parts button[aria-pressed=true]{border:2px solid #12643d;box-shadow:inset 0 0 0 1px #12643d}
.badge{border-radius:999px;font-size:11px;padding:2px 6px}.badge.same{background:#eef0ef;color:#647067}.badge.changed{background:#ffe08a;color:#5c4100}.badge.added{background:#dcf3e3;color:#17683d}.badge.removed{background:#fbe1e1;color:#8e2525}
.compare-summary{align-items:center;display:flex;flex-wrap:wrap;gap:6px 10px;margin:8px 0}.compare-summary button{font-size:12px;padding:5px 9px}.legend{color:#3d4a42;font-size:12px;margin:6px 0 10px}.key{border-radius:3px;display:inline-block;margin-right:10px;padding:1px 6px}.key.x{background:#ffe08a}.key.a{background:#dcf3e3}.key.r{background:#fbe1e1}.key.g{background:repeating-linear-gradient(45deg,#eef0ef 0 4px,#fff 4px 8px)}
.compare-panes{display:grid;gap:12px;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.pane{background:#fff;border:1px solid #d5dcd7;border-radius:8px;box-shadow:none;margin:0;min-width:0;padding:0}.pane>header{border-bottom:1px solid #e2e6e3;border-radius:8px 8px 0 0;display:grid;gap:2px;padding:8px 10px}.pane>header.current{border-top:5px solid #647067}.pane>header.incoming{border-top:5px solid #12643d}.pane>header small{color:#3d4a42}.pane>header a{color:#12643d;font-size:12px}.pane-empty{color:#647067;padding:24px 12px}.pane iframe{border:0;display:block;height:75vh;width:100%}
.grid-scroll{max-height:62vh;overflow:auto}.tt{border-collapse:separate;border-spacing:0;font:12px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace;table-layout:fixed;width:1px}.tt col{width:4.6em}.tt col.stop-col{width:14em}.tt th,.tt td{border-bottom:1px solid #eef0ef;border-right:1px solid #f3f4f3;height:1.35em;overflow:hidden;padding:3px 4px;text-align:center;text-overflow:ellipsis;vertical-align:middle;white-space:nowrap}
.tt thead th{background:#f4f6f5;position:sticky;top:0;z-index:1}.tt th.stop{background:#fff;font-family:system-ui,sans-serif;font-weight:600;left:0;position:sticky;text-align:left;z-index:2}.tt thead th.stop{background:#f4f6f5;z-index:3}
.tt col.a{background:#dcf3e3}.tt col.r{background:#fbe1e1}.tt col.g,.tt tr.g>*{background:repeating-linear-gradient(45deg,#eef0ef 0 4px,#fff 4px 8px)}.tt tr.a>*{background:#dcf3e3}.tt tr.r>*{background:#fbe1e1}.tt .x,.service-days.x,.footnotes .x{background:#ffe08a;font-weight:700}
.service-days,.footnotes{font-size:12px;margin:6px 10px}.footnotes{padding-left:16px}
@media(max-width:900px){body{padding:10px}.compare-panes{grid-template-columns:minmax(0,1fr)}.bulk-action{align-items:stretch;flex-direction:column}}`;

// Decisions post in place and follow the queued job; comparisons load one panel at a time.
const PAGE_SCRIPT = `(() => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const jobUrl = id => '/admin/timetable-reliability/jobs/' + encodeURIComponent(id);
  // Each job commits on its own, so a bulk request can finish partly published.
  // Resolves to 'done', 'failed' (nothing committed) or 'partial'.
  async function follow(ids, status, item, doneText) {
    const finished = new Map();
    for (;;) {
      const open = ids.filter(id => !finished.has(id));
      try {
        const jobs = await Promise.all(open.map(id => fetch(jobUrl(id), { headers: { Accept: 'application/json' } })
          .then(response => { if (!response.ok) throw new Error(); return response.json(); })));
        jobs.forEach((job, index) => { if (job.done) finished.set(open[index], job); });
        if (finished.size < ids.length) {
          status.textContent = ids.length === 1 ? jobs[0].label + '…' : finished.size + ' of ' + ids.length + ' publishing batches finished…';
          await wait(2000);
          continue;
        }
      } catch {
        status.textContent = 'Your decision is saved. Its status is temporarily unavailable; checking again…';
        await wait(5000);
        continue;
      }
      const jobs = [...finished.values()];
      const failed = jobs.filter(job => job.status === 'failed');
      const count = list => list.reduce((total, job) => total + (job.items || 1), 0);
      const errors = [...new Set(failed.map(job => job.error))].join(' ');
      const outcome = !failed.length ? 'done' : failed.length === jobs.length ? 'failed' : 'partial';
      status.className = 'job-status ' + (outcome === 'done' ? 'done' : 'failed');
      status.textContent = outcome === 'done' ? (doneText || jobs.map(job => job.label).join(' · ') + '.') + ' '
        : outcome === 'failed' ? errors + ' No timetable changes from this request were committed. '
        : 'Published ' + (count(jobs) - count(failed)) + ' of ' + count(jobs) + ' timetables. The other ' + count(failed)
          + ' were not published: ' + errors + ' ';
      const refresh = document.createElement('a');
      refresh.href = location.pathname + location.search;
      refresh.textContent = 'Refresh the review queue';
      status.append(refresh);
      if (item && outcome === 'done') item.classList.add('decided');
      return outcome;
    }
  }
  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form.matches('form.publish-form')) return;
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    if (button.disabled) return;
    button.disabled = true;
    let status = form.nextElementSibling;
    if (!status || !status.matches('.job-status')) {
      status = document.createElement('p');
      status.setAttribute('role', 'status');
      form.after(status);
    }
    status.className = 'job-status';
    status.textContent = 'Saving your decision…';
    try {
      const response = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)), headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error((await response.text()) || 'The decision could not be saved. Reload the review page.');
      const { jobs } = await response.json();
      form.hidden = true;
      const item = form.closest('[data-review-item]');
      const outcome = await follow(jobs.map(job => job.id), status, item, form.dataset.done);
      // Nothing committed, so the same request can be retried. After a partial
      // publish the signed list is stale; the reviewer refreshes instead.
      if (outcome === 'failed') {
        form.hidden = false;
        button.disabled = false;
      } else if (outcome === 'done' && form.dataset.doneLabel) {
        const badge = item.querySelector('[data-item-status]');
        if (badge) badge.textContent = form.dataset.doneLabel;
        if (badge && form.dataset.doneStatus) badge.className = 'status ' + form.dataset.doneStatus;
      }
    } catch (error) {
      status.className = 'job-status failed';
      status.textContent = error.message;
      button.disabled = false;
    }
  });
  for (const banner of document.querySelectorAll('[data-follow-jobs]')) {
    follow(banner.dataset.followJobs.split(','), banner, null, '');
  }

  let open = null;
  function close() {
    if (!open) return;
    open.wrapper.remove();
    open.opener.setAttribute('aria-expanded', 'false');
    open = null;
  }
  function show(root) {
    const pdf = root.dataset.view === 'pdf';
    root.querySelector('.compare-data').hidden = pdf;
    root.querySelector('.compare-pdf').hidden = !pdf;
    for (const tab of root.querySelectorAll('[data-compare-view]')) tab.setAttribute('aria-selected', String(tab.dataset.compareView === root.dataset.view));
    if (pdf) for (const frame of root.querySelectorAll('iframe[data-src]')) if (!frame.getAttribute('src')) frame.src = frame.dataset.src;
  }
  function syncScroll(root) {
    const panes = [...root.querySelectorAll('.compare-data .grid-scroll')];
    if (panes.length !== 2) return;
    let leader = null;
    panes.forEach((pane, index) => pane.addEventListener('scroll', () => {
      if (leader && leader !== pane) return;
      leader = pane;
      panes[1 - index].scrollLeft = pane.scrollLeft;
      panes[1 - index].scrollTop = pane.scrollTop;
      cancelAnimationFrame(pane.release);
      pane.release = requestAnimationFrame(() => { leader = null; });
    }, { passive: true }));
  }
  async function load(container, url) {
    container.setAttribute('aria-busy', 'true');
    if (!container.querySelector('.compare')) container.innerHTML = '<p class="job-status">Loading comparison…</p>';
    try {
      const response = await fetch(url);
      const html = await response.text();
      if (!response.ok) throw new Error(html || 'The comparison could not be loaded.');
      container.innerHTML = html;
      const root = container.querySelector('.compare');
      show(root);
      syncScroll(root);
    } catch (error) {
      container.innerHTML = '';
      const message = document.createElement('p');
      message.className = 'job-status failed';
      message.textContent = error.message;
      container.append(message);
    } finally { container.removeAttribute('aria-busy'); }
  }
  document.addEventListener('click', event => {
    const opener = event.target.closest('[data-compare]');
    if (opener) {
      const reopen = !open || open.opener !== opener;
      close();
      if (!reopen) return;
      const item = opener.closest('[data-review-item]');
      let wrapper, container;
      if (item && item.tagName === 'TR') {
        wrapper = document.createElement('tr');
        wrapper.className = 'compare-row';
        container = wrapper.insertCell();
        container.colSpan = item.cells.length;
        item.after(wrapper);
      } else {
        wrapper = container = document.createElement('div');
        (opener.closest('.compare-actions') || opener).after(wrapper);
      }
      opener.setAttribute('aria-expanded', 'true');
      open = { opener, wrapper };
      load(container, opener.dataset.compare);
      return;
    }
    const part = event.target.closest('[data-compare-load]');
    if (part) {
      const root = part.closest('.compare');
      const url = new URL(part.dataset.compareLoad, location.href);
      url.searchParams.set('view', root.dataset.view);
      load(root.parentElement, url);
      return;
    }
    const tab = event.target.closest('[data-compare-view]');
    if (tab) {
      const root = tab.closest('.compare');
      root.dataset.view = tab.dataset.compareView;
      show(root);
      return;
    }
    if (event.target.closest('[data-compare-close]') && open) {
      const opener = open.opener;
      close();
      opener.focus();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && open && open.wrapper.contains(document.activeElement)) {
      const opener = open.opener;
      close();
      opener.focus();
    }
  });
})();`;

function jobLabel(job) {
  const withdrawal = job.action.endsWith('_withdraw') || job.withdrawn === 'true';
  return { queued: 'Queued for publishing', running: 'Publishing timetable',
    succeeded: withdrawal ? 'Timetable withdrawn' : 'Timetable published', failed: 'Publishing failed' }[job.status];
}

function renderJobBanner(followedJobs) {
  if (!followedJobs.length) return '';
  const ids = followedJobs.map(job => Number(job.id));
  return `<section class="job-banner" data-review-item><p class="job-status" role="status" data-follow-jobs="${ids.join(',')}">
    ${followedJobs.map(job => `Request ${Number(job.id)}: ${escapeHtml(jobLabel(job))}`).join(' · ')}</p></section>`;
}

function renderAdminPage({ sources, checkRuns, audit, samples, sectionGroups = [], query = {}, queues: suppliedQueues, operators: suppliedOperators, documentIssues, jobs = [], unchangedSources, followedJobs = [] }, password) {
  const today = johannesburgDate();
  const queues = suppliedQueues || buildReviewQueues(sources, sectionGroups, query, source => sourceReviewState(source, today), today);
  const { options } = queues;
  const returnField = `<input type="hidden" name="return_query" value="${escapeHtml(new URLSearchParams(options).toString())}">`;
  const sourcePages = renderPagination(queues.sources, 'source_page', options, escapeHtml);
  const sectionPages = renderPagination(queues.sections, 'section_page', options, escapeHtml);
  const operators = suppliedOperators || [...new Set([...sources.map(source => source.operator), ...(sectionGroups.length ? ['GABS'] : [])])].filter(Boolean).sort();
  const unchanged = renderUnchangedBulk(unchangedSources || queues.sources.matching || [], queues.sections.matching || [], password, returnField,
    Boolean(options.q || options.operator || options.status));
  const sourcesNeedReview = queues.sources.items.some(source => source.pending_version_id && !source.section_mode);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Fika timetable reliability review</title>
  <style>${PAGE_STYLE}</style></head><body><main>
  <h1>Timetable reliability review</h1><p>Golden Arrow updates to existing trip times and dates can publish automatically. Structural changes and unresolved source conflicts need review.
    Use <strong>Compare current and new side by side</strong> to see the live timetable next to the incoming one before you decide.</p>
  <div class="metrics">${checkRuns.length ? checkRuns.map((run) => `<div class="metric"><strong>${escapeHtml(run.status)}</strong><br>${escapeHtml(formatDateTime(run.finished_at || run.started_at))}<br><small>${escapeHtml(run.sources_changed)} changed · ${escapeHtml(run.sources_failed)} failed</small>
      ${run.operator_results?.gabs_automation ? `<br><small>Automatic publishing ${run.operator_results.gabs_automation.publishing_enabled ? 'enabled' : 'disabled'} · ${escapeHtml(run.operator_results.gabs_automation.automatic || 0)} safe updates · ${escapeHtml(run.operator_results.gabs_automation.unchanged || 0)} unchanged · ${escapeHtml(run.operator_results.gabs_automation.scheduled || 0)} scheduled · ${escapeHtml(run.operator_results.gabs_automation.manual_review || 0)} need review · ${escapeHtml(run.operator_results.gabs_automation.failed || 0)} failed</small>` : ''}
      ${renderScheduledPublication(run.operator_results?.scheduled_publication)}</div>`).join('') : '<p class="empty">No checks recorded.</p>'}</div>
  ${renderJobBanner(followedJobs)}
  ${jobs.length ? `<section><h2>Recent publishing requests</h2><ul>${jobs.map(job => `<li><a href="/admin/timetable-reliability/jobs/${Number(job.id)}">Request ${Number(job.id)}</a> · ${escapeHtml(job.status)}</li>`).join('')}</ul></section>` : ''}
  <section aria-label="Review filters">${renderFilters(options, operators, escapeHtml)}
  <p class="muted">Routes needing a decision appear first. Matching routes retain sibling directions and PDF evidence.</p>
  <p>${unchanged ? '<a href="#unchanged">Unchanged timetables</a> · ' : ''}<a href="#sections">Golden Arrow routes (${queues.sections.total})</a> · <a href="#sources">MyCiTi reviews and source registry (${queues.sources.total})</a> · <a href="#audit">Weekly audit</a></p></section>
  ${unchanged}
  <section id="sections"><h2>Golden Arrow routes</h2>${sectionPages}
  ${renderSectionReviews(queues.sections.items, { escapeHtml, actionToken, comparisonSummary, compareButtons, returnField, today }, password) || '<p class="empty">No timetable sections match these filters.</p>'}${sectionPages}</section>
  <section id="document-issues"><h2>Document check problems</h2>${(documentIssues || sources.filter(s => s.section_mode && (s.latest_check_error || s.document_issues?.length))).map(s => `<p><strong>Catalogue ${escapeHtml(s.source_key)}</strong>: ${escapeHtml(s.latest_check_error || s.document_issues.map(i => i.error).join('; '))}</p>`).join('') || '<p class="muted">No document check problems recorded.</p>'}</section>
  <section id="sources"><details${sourcesNeedReview ? ' open' : ''}><summary>MyCiTi reviews and source registry</summary>${sourcePages}${renderSources(queues.sources.items, password, returnField)}${sourcePages}</details></section>
  <section id="audit"><h2>Weekly source-accuracy audit</h2><p>This compares Fika entries with captured operator PDFs. It is not a punctuality audit.</p>${renderAudit(audit, samples, password, returnField)}</section>
  </main><script>${PAGE_SCRIPT}</script></body></html>`;
}

function createAuthGuard(username, password) {
  return function authenticate(req, res) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    if (!username || !password) {
      res.status(503).type('text/plain').send('Timetable reliability authentication is not configured.');
      return null;
    }
    if (!isAuthorized(req.get('authorization'), username, password)) {
      res.set('WWW-Authenticate', 'Basic realm="Fika timetable reliability", charset="UTF-8"');
      res.status(401).type('text/plain').send('Authentication required.');
      return null;
    }
    return parseBasicAuthorization(req.get('authorization'))?.username || username;
  };
}

const BULK_JOB_SIZE = 25;
const wantsJson = req => /application\/json/.test(req.get('accept') || '');

function createTimetableReliabilityHandlers({ database, username, password }) {
  const authenticate = createAuthGuard(username, password);
  // The page posts with fetch and follows the job in place. Without JavaScript
  // the reviewer returns to the same review position, which follows the job.
  async function submit(req, res, action, payloads, anchor = 'sources') {
    const jobs = await enqueuePublications(database, action, [].concat(payloads), reviewReturnUrl(req.body.return_query, anchor));
    if (wantsJson(req)) return res.status(202).json({ jobs: jobs.map(job => ({ id: Number(job.id), status: job.status })) });
    res.redirect(303, reviewReturnUrl(req.body.return_query, anchor, { jobs: jobs.map(job => Number(job.id)).join(',') }));
  }

  async function handleTimetableAction(req, res, withdraw) {
    const reviewer = authenticate(req, res);
    if (!reviewer) return;
    const number = req.params.number;
    const snapshot = String(req.body.snapshot || '');
    const selectedVersionId = String(req.body.selected_version_id || '') || null;
    if (!/^\d{6}$/.test(number) || !/^[a-f0-9]{64}$/.test(snapshot)
      || (selectedVersionId && !/^[1-9]\d*$/.test(selectedVersionId))) return res.status(400).send('Invalid timetable decision.');
    if (!secureEqual(req.body.token, actionToken(password, withdraw ? 'timetable-withdraw' : 'timetable-approve', `${number}:${snapshot}`))) {
      return res.status(409).send('Invalid or stale timetable review token. Reload the review page.');
    }
    try {
      await ensureTimetableReliabilitySchema(database);
      await submit(req, res, 'timetable', { number, snapshot, reviewer, note: String(req.body.note || '').trim().slice(0, 500),
        withdraw, restore: req.body.restore === 'yes', selectedVersionId }, 'sections');
    } catch (error) { res.status(409).type('text/plain').send(error.message); }
  }
  async function handleSectionAction(req, res, withdraw) {
    const reviewer = authenticate(req, res);
    if (!reviewer) return;
    const sectionId = req.params.id;
    const versionId = req.body.version_id;
    if (!/^[1-9][0-9]*$/.test(String(sectionId)) || !/^[1-9][0-9]*$/.test(String(versionId))) return res.status(400).send('Invalid section revision.');
    try {
      await ensureTimetableReliabilitySchema(database);
      const { rows } = await database.query('SELECT content_sha256 FROM timetable_section_versions WHERE id=$1 AND section_id=$2;', [versionId, sectionId]);
      const identifier = withdraw ? `${sectionId}:${versionId}` : `${sectionId}:${versionId}:${rows[0]?.content_sha256}`;
      if (!rows[0] || !secureEqual(req.body.token, actionToken(password, withdraw ? 'section-withdraw' : 'section-approve', identifier))) return res.status(409).send('Invalid or stale section review token. Reload the review page.');
      await submit(req, res, withdraw ? 'section_withdraw' : 'section_approve', {
        sectionId, versionId, reviewer, note: String(req.body.note || '').trim(),
        overrideSource: req.body.source_override === 'yes',
      }, 'sections');
    } catch (error) { res.status(409).type('text/plain').send(error.message); }
  }

  return {
    async job(req, res) {
      if (!authenticate(req, res)) return;
      if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(400).send('Invalid publishing job.');
      try {
        const { rows } = await database.query(`SELECT id,action,status,error,created_at,return_url,payload->>'withdraw' AS withdrawn,
            CASE WHEN action='bulk_approve' THEN COALESCE(jsonb_array_length(payload->'candidates'),0)
              +COALESCE(jsonb_array_length(payload->'timetables'),0) ELSE 1 END AS items
          FROM timetable_publication_jobs WHERE id=$1;`, [req.params.id]);
        const job = rows[0];
        if (!job) return res.status(404).send('Publishing job not found.');
        const pending = ['queued','running'].includes(job.status);
        const label = jobLabel(job);
        if (wantsJson(req)) {
          return res.json({ id: Number(job.id), status: job.status, label, done: !pending,
            error: job.status === 'failed' ? job.error : null, items: Number(job.items ?? 1) });
        }
        if (pending) res.set('Refresh', '2');
        const delayed = pending && Date.now() - new Date(job.created_at).getTime() > 60_000;
        res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
          <title>${escapeHtml(label)} | Fika</title>
          <style>body{font-family:system-ui,sans-serif;background:#f4f2ed;color:#17211b;margin:0;padding:24px}
          main{max-width:640px;margin:48px auto;background:white;padding:32px;border-radius:12px;box-shadow:0 2px 10px #17211b0d}
          h1{font-size:1.7rem}p{line-height:1.6}a{color:#12643d}a:focus-visible{outline:3px solid #12643d;outline-offset:3px}
          @media(max-width:600px){main{margin:12px auto;padding:20px}}</style></head><body><main aria-live="polite">
          <h1>${escapeHtml(label)}</h1><p>Request ${Number(job.id)}</p>
          ${pending ? '<p>Your decision is saved. You can leave this page; it refreshes automatically while open.</p>' : ''}
          ${delayed ? '<p>This request is taking longer than usual. It remains saved. Processing will resume when the service is available.</p>' : ''}
          ${job.status === 'failed' ? `<p>${escapeHtml(job.error)}</p><p>No timetable changes from this request were committed.</p>` : ''}
          <p><a href="${escapeHtml(job.return_url)}">Return to timetable review</a></p>
          <p><a href="/">Open passenger timetables</a></p></main></body></html>`);
      } catch (error) { res.status(503).send('Publishing status is temporarily unavailable. Refresh this page.'); }
    },
    approveTimetable: (req, res) => handleTimetableAction(req, res, false),
    withdrawTimetable: (req, res) => handleTimetableAction(req, res, true),
    async report(req, res) {
      if (!authenticate(req, res)) return;
      try {
        await ensureTimetableReliabilitySchema(database);
        const page = await readAdminReviewPage(database, req.query);
        const followed = String(req.query.jobs || '').split(',').filter(id => /^[1-9]\d{0,17}$/.test(id)).slice(0, 50);
        const [checkResult, auditResult, jobResult, followedResult] = await Promise.all([
          database.query(`SELECT * FROM timetable_source_check_runs ORDER BY started_at DESC, id DESC LIMIT 5;`),
          database.query(`SELECT * FROM timetable_audit_runs WHERE status != 'cancelled' ORDER BY audit_week DESC, id DESC LIMIT 1;`),
          database.query(`SELECT id,status FROM timetable_publication_jobs ORDER BY id DESC LIMIT 10;`),
          followed.length ? database.query(`SELECT id,action,status,payload->>'withdraw' AS withdrawn
            FROM timetable_publication_jobs WHERE id=ANY($1::bigint[]) ORDER BY id;`, [followed]) : { rows: [] },
        ]);
        const audit = auditResult.rows[0] || null;
        const sampleResult = audit ? await database.query(`
          SELECT samples.*, sources.source_key, versions.pdf_sha256
          FROM timetable_audit_samples AS samples
          JOIN timetable_sources AS sources ON sources.id = samples.source_id
          JOIN timetable_source_versions AS versions ON versions.id = samples.source_version_id
          WHERE samples.audit_run_id = $1
          ORDER BY samples.operator, samples.direction_ordinal, samples.service_day, samples.id;
        `, [audit.id]) : { rows: [] };
        res.type('html').send(renderAdminPage({
          ...page,
          jobs: jobResult.rows,
          followedJobs: followedResult.rows,
          query: req.query,
          checkRuns: checkResult.rows,
          audit,
          samples: sampleResult.rows,
        }, password));
      } catch (error) {
        console.error('Unable to render timetable reliability admin', error);
        res.status(500).type('text/plain').send('Unable to load timetable reliability review.');
      }
    },

    async pdf(req, res) {
      if (!authenticate(req, res)) return;
      if (!/^\d+$/.test(req.params.id)) {
        res.status(400).type('text/plain').send('Version id must be numeric.');
        return;
      }
      try {
        await ensureTimetableReliabilitySchema(database);
        const { rows } = await database.query(`
          SELECT versions.pdf_bytes, versions.pdf_sha256, sources.operator, sources.source_key
          FROM timetable_source_versions AS versions
          JOIN timetable_sources AS sources ON sources.id = versions.source_id
          WHERE versions.id = $1 LIMIT 1;
        `, [req.params.id]);
        if (!rows[0]) {
          res.status(404).type('text/plain').send('Captured PDF not found.');
          return;
        }
        res.set('Content-Disposition', `inline; filename="${rows[0].operator}-${rows[0].source_key}-${rows[0].pdf_sha256.slice(0, 12)}.pdf"`);
        res.set('X-Content-Type-Options', 'nosniff');
        res.type('application/pdf').send(rows[0].pdf_bytes);
      } catch (error) {
        console.error('Unable to load captured timetable PDF', error);
        res.status(500).type('text/plain').send('Unable to load captured PDF.');
      }
    },

    async comparison(req, res) {
      if (!authenticate(req, res)) return;
      if (!/^\d+$/.test(req.params.id)) {
        res.status(400).type('text/plain').send('Version id must be numeric.');
        return;
      }
      try {
        await ensureTimetableReliabilitySchema(database);
        const { rows } = await database.query(`
          SELECT versions.id, versions.comparison, versions.comparison_gzip, sources.operator, sources.source_key
          FROM timetable_source_versions AS versions
          JOIN timetable_sources AS sources ON sources.id = versions.source_id
          WHERE versions.id = $1 LIMIT 1;
        `, [req.params.id]);
        if (!rows[0]) {
          res.status(404).type('text/plain').send('Comparison not found.');
          return;
        }
        res.set('Content-Disposition', `inline; filename="${rows[0].operator}-${rows[0].source_key}-comparison.json"`);
        res.set('X-Content-Type-Options', 'nosniff');
        await sendComparisonEvidence(res, {
          source_version_id: Number(rows[0].id),
          operator: rows[0].operator,
          source_key: rows[0].source_key,
          comparison: rows[0].comparison,
        }, rows[0].comparison_gzip);
      } catch (error) {
        console.error('Unable to load timetable comparison', error);
        if (!res.headersSent && !res.destroyed) res.status(500).type('text/plain').send('Unable to load comparison.');
        else if (!res.destroyed) res.destroy(error);
      }
    },

    async compare(req, res) {
      if (!authenticate(req, res)) return;
      const { kind, id } = req.params;
      const { against, part, view, all } = req.query || {};
      if (!['source', 'section'].includes(kind) || !/^[1-9]\d{0,17}$/.test(id)
        || (against !== undefined && !/^[1-9]\d{0,17}$/.test(String(against)))
        || (part !== undefined && !/^\d{1,4}$/.test(String(part)))) {
        return res.status(400).type('text/plain').send('Invalid comparison request.');
      }
      try {
        await ensureTimetableReliabilitySchema(database);
        const comparison = await readComparison(database, { kind, id, against: against || null,
          part: part === undefined ? null : Number(part), view: view === 'pdf' ? 'pdf' : 'data', all: all === '1' });
        res.type('html').send(renderComparison(comparison, { escapeHtml }));
      } catch (error) {
        if (error instanceof ComparisonError) return res.status(error.status).type('text/plain').send(error.message);
        console.error('Unable to render timetable comparison', error);
        res.status(500).type('text/plain').send('Unable to load the comparison.');
      }
    },

    async sectionComparison(req, res) {
      if (!authenticate(req, res)) return;
      if (!/^[1-9][0-9]*$/.test(req.params.id)) return res.status(400).send('Invalid section revision.');
      const against = req.query?.against;
      if (against && !/^[1-9][0-9]*$/.test(against)) return res.status(400).send('Invalid comparison revision.');
      try {
        await ensureTimetableReliabilitySchema(database);
        const { rows } = await database.query('SELECT id,section_id,document_version_id,extraction,parse_error,comparison,comparison_gzip,source_pages FROM timetable_section_versions WHERE id=$1;', [req.params.id]);
        if (!rows[0]) return res.status(404).send('Section revision not found.');
        if (against) {
          const other = await database.query('SELECT id,extraction FROM timetable_section_versions WHERE id=$1;', [against]);
          if (!other.rows[0]) return res.status(404).send('Comparison revision not found.');
          if (!rows[0].extraction || other.rows[0].extraction?.source_key !== rows[0].extraction.source_key) {
            return res.status(400).send('Compare two valid copies of the same timetable number.');
          }
          rows[0].against_section_version_id = Number(against);
          rows[0].copy_differences = compareSectionCopies(other.rows[0].extraction, rows[0].extraction);
        }
        const { comparison_gzip: archive, ...evidence } = rows[0];
        await sendComparisonEvidence(res, evidence, archive);
      } catch (error) {
        if (!res.headersSent && !res.destroyed) res.status(500).send('Unable to load section evidence.');
        else if (!res.destroyed) res.destroy(error);
      }
    },

    async approveSection(req, res) {
      return handleSectionAction(req, res, false);
    },

    async withdrawSection(req, res) {
      return handleSectionAction(req, res, true);
    },

    async approve(req, res) {
      const reviewer = authenticate(req, res);
      if (!reviewer) return;
      const { id: sourceId } = req.params;
      const versionId = req.body.version_id;
      if (!/^\d+$/.test(sourceId) || !/^\d+$/.test(String(versionId || ''))) {
        res.status(400).type('text/plain').send('Source and version ids must be numeric.');
        return;
      }
      try {
        await ensureTimetableReliabilitySchema(database);
        const { rows } = await database.query('SELECT pending_version_id FROM timetable_sources WHERE id = $1 LIMIT 1;', [sourceId]);
        const versionResult = await database.query('SELECT pdf_sha256 FROM timetable_source_versions WHERE id = $1 AND source_id = $2 LIMIT 1;', [versionId, sourceId]);
        const identifier = `${sourceId}:${versionId}:${versionResult.rows[0]?.pdf_sha256 || ''}`;
        if (!rows[0] || Number(rows[0].pending_version_id) !== Number(versionId) || !secureEqual(req.body.token, actionToken(password, 'approve', identifier))) {
          res.status(409).type('text/plain').send('This review candidate changed or the approval token is invalid. Reload the review page.');
          return;
        }
        await submit(req, res, 'source_approve', {
          sourceId: Number(sourceId),
          versionId: Number(versionId),
          reviewer,
          note: String(req.body.note || '').trim(),
        });
      } catch (error) {
        console.error('Unable to approve timetable source version', error);
        res.status(409).type('text/plain').send(`Approval failed: ${error.message}`);
      }
    },

    async bulkApproveUnchanged(req, res) {
      const reviewer = authenticate(req, res);
      if (!reviewer) return;
      try {
        await ensureTimetableReliabilitySchema(database);
        let ids, numbers;
        try { ids = JSON.parse(req.body.candidate_ids ?? '[]'); numbers = JSON.parse(req.body.timetable_numbers ?? '[]'); } catch { ids = null; }
        if (!Array.isArray(ids) || !Array.isArray(numbers) || !(ids.length + numbers.length) || ids.length > 1000 || numbers.length > 1000 ||
          ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length ||
          numbers.some(number => typeof number !== 'string' || !/^\d{6}$/.test(number)) || new Set(numbers).size !== numbers.length) {
          return res.status(400).send('Invalid bulk approval selection. Reload the review page.');
        }
        const { rows } = !ids.length ? { rows: [] } : await database.query(`
          SELECT
            sources.id,
            sources.section_mode,
            sources.pending_version_id,
            pending.pdf_sha256 AS pending_pdf_sha256,
            pending.source_effective_date AS pending_source_effective_date,
            pending.comparison AS pending_comparison
          FROM timetable_sources AS sources
          JOIN timetable_source_versions AS pending ON pending.id = sources.pending_version_id
          WHERE pending.review_status = 'pending' AND sources.id=ANY($1::bigint[])
          ORDER BY sources.id;
        `, [ids]);
        const selectedRows = rows.filter(row => ids.includes(Number(row.id)));
        const timetables = numbers.length ? getBulkUnchangedTimetables(await readSectionReviewIndex(database, { numbers })) : [];
        if (selectedRows.length !== ids.length || timetables.length !== numbers.length) {
          return res.status(409).type('text/plain').send('The selected candidates changed. Reload the review page.');
        }
        const candidates = getBulkUnchangedCandidates(selectedRows);
        const identifier = bulkApprovalIdentifier(candidates, timetables);
        if (candidates.length !== ids.length || !secureEqual(
          req.body.token,
          actionToken(password, 'bulk-approve-unchanged', identifier)
        )) {
          res.status(409).type('text/plain').send('The unchanged candidate list changed or the approval token is invalid. Reload the review page.');
          return;
        }

        // Bounded batches keep each publication transaction and lock short.
        const note = String(req.body.note || '').trim() || 'unchanged';
        const items = [...candidates.map(candidate => ({ candidate })), ...timetables.map(timetable => ({ timetable }))];
        const batches = [];
        for (let start = 0; start < items.length; start += BULK_JOB_SIZE) {
          const batch = items.slice(start, start + BULK_JOB_SIZE);
          batches.push({ candidates: batch.flatMap(item => item.candidate || []), timetables: batch.flatMap(item => item.timetable || []), reviewer, note });
        }
        await submit(req, res, 'bulk_approve', batches, 'unchanged');
      } catch (error) {
        console.error('Unable to bulk approve unchanged timetable source versions', error);
        res.status(409).type('text/plain').send(`Bulk approval failed: ${error.message}`);
      }
    },

    async withdraw(req, res) {
      const reviewer = authenticate(req, res);
      if (!reviewer) return;
      const sourceId = req.params.id;
      if (!/^\d+$/.test(sourceId)) {
        res.status(400).type('text/plain').send('Source id must be numeric.');
        return;
      }
      try {
        await ensureTimetableReliabilitySchema(database);
        const { rows } = await database.query('SELECT approved_version_id,pending_version_id FROM timetable_sources WHERE id = $1 LIMIT 1;', [sourceId]);
        const identifier = `${sourceId}:${rows[0]?.approved_version_id || ''}:${rows[0]?.pending_version_id || ''}`;
        if (!rows[0] || !secureEqual(req.body.token, actionToken(password, 'withdraw', identifier))) {
          res.status(409).type('text/plain').send('The source changed or the withdrawal token is invalid. Reload the review page.');
          return;
        }
        await submit(req, res, 'source_withdraw', {
          sourceId: Number(sourceId),
          expectedVersionId: rows[0].approved_version_id,
          expectedPendingVersionId: rows[0].pending_version_id,
          reviewer,
          note: String(req.body.note || '').trim(),
        });
      } catch (error) {
        console.error('Unable to withdraw timetable source', error);
        res.status(409).type('text/plain').send(`Withdrawal failed: ${error.message}`);
      }
    },

    async audit(req, res) {
      const reviewer = authenticate(req, res);
      if (!reviewer) return;
      const auditId = req.params.id;
      if (!/^\d+$/.test(auditId) || !secureEqual(req.body.token, actionToken(password, 'audit', auditId))) {
        res.status(409).type('text/plain').send('The audit token is invalid. Reload the review page.');
        return;
      }
      const client = typeof database.connect === 'function' ? await database.connect() : database;
      try {
        await ensureTimetableReliabilitySchema(database);
        await client.query('BEGIN');
        const auditResult = await client.query('SELECT * FROM timetable_audit_runs WHERE id = $1 FOR UPDATE;', [auditId]);
        if (!auditResult.rows[0] || !['planned', 'in_progress'].includes(auditResult.rows[0].status)) {
          throw new Error('Audit is missing, complete, or was invalidated by a timetable publication.');
        }
        const sampleResult = await client.query('SELECT id FROM timetable_audit_samples WHERE audit_run_id = $1 ORDER BY id;', [auditId]);
        for (const sample of sampleResult.rows) {
          const result = req.body[`sample_${sample.id}`];
          if (result !== 'match' && result !== 'mismatch') continue;
          await client.query(`UPDATE timetable_audit_samples SET matched = $1, reviewed_at = now() WHERE id = $2 AND audit_run_id = $3;`, [result === 'match', sample.id, auditId]);
        }
        const totalsResult = await client.query(`
          SELECT COUNT(*)::integer AS sampled_count,
            COUNT(matched)::integer AS reviewed_count,
            COUNT(*) FILTER (WHERE matched)::integer AS matched_count,
            COUNT(*) FILTER (WHERE matched = false)::integer AS mismatched_count
          FROM timetable_audit_samples WHERE audit_run_id = $1;
        `, [auditId]);
        const totals = totalsResult.rows[0];
        const complete = Number(totals.sampled_count) >= 100 && Number(totals.reviewed_count) === Number(totals.sampled_count);
        const citation = complete ? `${totals.matched_count} of ${totals.sampled_count} sampled departures matched the cited operator PDF.` : null;
        await client.query(`
          UPDATE timetable_audit_runs SET sampled_count = $2, matched_count = $3, mismatched_count = $4,
            status = $5, citation_text = $6, reviewer = $7, notes = $8,
            completed_at = CASE WHEN $5 = 'completed' THEN now() ELSE NULL END
          WHERE id = $1;
        `, [auditId, totals.sampled_count, totals.matched_count, totals.mismatched_count, complete ? 'completed' : 'in_progress', citation, reviewer, String(req.body.notes || '').trim() || null]);
        if (complete) {
          await client.query(`UPDATE timetable_sources SET last_manually_verified_on = (now() AT TIME ZONE 'Africa/Johannesburg')::date, updated_at = now() WHERE id IN (SELECT DISTINCT source_id FROM timetable_audit_samples WHERE audit_run_id = $1);`, [auditId]);
          await client.query(`
            UPDATE timetable_sources
            SET status = 'changed_review_required', updated_at = now()
            WHERE id IN (
              SELECT DISTINCT source_id
              FROM timetable_audit_samples
              WHERE audit_run_id = $1 AND matched = false
            );
          `, [auditId]);
          await client.query(`UPDATE timetable_sections SET audit_review_required=true,status='changed_review_required'
            WHERE id IN (SELECT versions.section_id FROM timetable_audit_samples samples
              JOIN timetable_section_versions versions ON versions.id=samples.section_version_id
              WHERE samples.audit_run_id=$1 AND samples.matched=false);`, [auditId]);
          await client.query(`UPDATE timetable_sections SET last_manually_verified_on=(now() AT TIME ZONE 'Africa/Johannesburg')::date
            WHERE id IN (SELECT versions.section_id FROM timetable_audit_samples samples
              JOIN timetable_section_versions versions ON versions.id=samples.section_version_id
              WHERE samples.audit_run_id=$1);`, [auditId]);
          await client.query(`
            INSERT INTO timetable_source_events (source_id, event_type, actor, details)
            SELECT source_id, 'weekly_audit_mismatch', $2,
              jsonb_build_object(
                'audit_run_id', $1::bigint,
                'mismatched_sample_count', COUNT(*)::integer
              )
            FROM timetable_audit_samples
            WHERE audit_run_id = $1 AND matched = false
            GROUP BY source_id;
          `, [auditId, reviewer]);
          await client.query(`INSERT INTO timetable_source_events (event_type, actor, details) VALUES ('weekly_audit_completed', $1, jsonb_build_object('audit_run_id', $2::bigint, 'sampled_count', $3::integer, 'matched_count', $4::integer, 'statement', $5::text));`, [reviewer, auditId, totals.sampled_count, totals.matched_count, citation]);
        }
        await client.query('COMMIT');
        res.redirect(303, reviewReturnUrl(req.body.return_query, 'audit'));
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch {}
        console.error('Unable to record timetable audit', error);
        res.status(409).type('text/plain').send(`Audit update failed: ${error.message}`);
      } finally {
        if (client !== database && typeof client.release === 'function') client.release();
      }
    },
  };
}

module.exports = {
  actionToken,
  bulkApprovalIdentifier,
  comparisonSummary,
  createTimetableReliabilityHandlers,
  getBulkUnchangedCandidates,
  isPendingVersionEffective,
  johannesburgDate,
  renderAdminPage,
  secureEqual,
};
