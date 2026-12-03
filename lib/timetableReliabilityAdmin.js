const { sendComparisonEvidence } = require('./comparisonEvidence');
const { readAdminReviewPage } = require('./timetableAdminPageData');
const { compareSectionCopies } = require('./timetableSectionReview');
const { renderSectionReviews } = require('./renderTimetableSections');
const { buildReviewQueues, renderFilters, renderPagination, reviewReturnUrl } = require('./reliabilityReviewQueue');
const { enqueuePublication } = require('./timetablePublicationJobs');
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

function bulkApprovalIdentifier(candidates) {
  return JSON.stringify(candidates.map((candidate) => [
    candidate.sourceId,
    candidate.versionId,
    candidate.pdfSha256,
  ]));
}

function sourceReviewState(source, today) {
  if (source.section_mode) return 'sections';
  if (!source.pending_version_id) return 'current';
  if (source.pending_comparison?.parse_error) return 'blocked';
  return isPendingVersionEffective(source, today) ? 'ready' : 'future';
}

function renderSources(sources, password, returnField = '') {
  if (!sources.length) {
    return '<p class="empty">No sources match these filters.</p>';
  }

  const today = johannesburgDate();
  const unchangedCandidates = getBulkUnchangedCandidates(sources, today);
  const bulkAction = unchangedCandidates.length ? `<form class="bulk-action" method="post" action="/admin/timetable-reliability/sources/bulk-approve-unchanged">
    ${returnField}<input type="hidden" name="candidate_ids" value="${escapeHtml(JSON.stringify(unchangedCandidates.map(candidate => candidate.sourceId)))}">
    <input type="hidden" name="token" value="${actionToken(password, 'bulk-approve-unchanged', bulkApprovalIdentifier(unchangedCandidates))}">
    <label>Review note<input name="note" required maxlength="500" value="unchanged"></label>
    <button class="approve" type="submit">Approve and publish ${unchangedCandidates.length} unchanged route${unchangedCandidates.length === 1 ? '' : 's'} on this page</button>
  </form>` : '';

  return `${bulkAction}<div class="table-wrap"><table>
    <thead><tr><th>Source</th><th>Coverage</th><th>Fingerprint / versions</th><th>Review</th><th>Actions</th></tr></thead>
    <tbody>${sources.map((source) => {
      if (source.section_mode) return `<tr><td><strong>${escapeHtml(source.operator)} ${escapeHtml(source.source_key)}</strong><br>${escapeHtml(source.route_name)}</td><td colspan="4">Document evidence · review the individual <a href="#sections">timetable sections</a> below.
        <p><a href="${escapeHtml(source.official_source_url)}">Official source</a> · Downloaded ${escapeHtml(formatDateTime(source.last_downloaded_at))}</p>
        ${source.latest_check_error ? `<p class="parse-error">Latest document check: ${escapeHtml(source.latest_check_error)}</p>` : ''}
        ${(source.document_issues || []).map(issue => `<p class="parse-error">${escapeHtml(issue.error)}</p>`).join('')}</td></tr>`;
      const approveIdentifier = `${source.id}:${source.pending_version_id || ''}:${source.pending_pdf_sha256 || ''}`;
      const withdrawIdentifier = `${source.id}:${source.approved_version_id || ''}:${source.pending_version_id || ''}`;
      const parseFailed = Boolean(source.pending_comparison?.parse_error);
      const pendingNotEffective = Boolean(source.pending_version_id) && !isPendingVersionEffective(source, today);
      return `<tr>
        <td><strong>${escapeHtml(source.operator)} ${escapeHtml(source.source_key)}</strong><br>${escapeHtml(source.route_name || 'Route not parsed')}<br><a href="${escapeHtml(source.official_source_url)}">official source</a><br><span class="status ${escapeHtml(source.status)}">${escapeHtml(statusLabel(source.status))}</span></td>
        <td>${escapeHtml((source.direction_names || []).join(' · ') || 'Not parsed')}<br><small>${escapeHtml((source.service_day_coverage || []).join(', ') || 'No days parsed')}</small><br><small>Effective ${escapeHtml(formatDate(source.source_effective_date))}</small></td>
        <td><code title="${escapeHtml(source.current_pdf_sha256 || '')}">${escapeHtml((source.current_pdf_sha256 || 'Not downloaded').slice(0, 16))}${source.current_pdf_sha256 ? '…' : ''}</code><br><small>${escapeHtml(source.parser_version)} / ${escapeHtml(source.import_version)}</small><br><small>Downloaded ${escapeHtml(formatDateTime(source.last_downloaded_at))}</small></td>
        <td>${source.pending_version_id ? `${comparisonSummary(source.pending_comparison)}<br><a href="/admin/timetable-reliability/versions/${Number(source.pending_version_id)}/pdf">captured PDF (${escapeHtml(source.pending_pdf_size_bytes)} bytes)</a><br><a href="/admin/timetable-reliability/versions/${Number(source.pending_version_id)}/comparison">full comparison JSON</a>` : '<span class="muted">No pending version.</span>'}</td>
        <td>
          ${source.pending_version_id && !parseFailed ? `<form method="post" action="/admin/timetable-reliability/sources/${Number(source.id)}/approve">${returnField}<input type="hidden" name="version_id" value="${Number(source.pending_version_id)}"><input type="hidden" name="token" value="${actionToken(password, 'approve', approveIdentifier)}"><label>Review note<input name="note" required maxlength="500"></label><button class="approve" type="submit"${pendingNotEffective ? ` disabled title="Available from ${escapeHtml(formatDate(source.pending_source_effective_date))}"` : ''}>Approve and publish</button>${pendingNotEffective ? `<p class="muted">Cannot publish before its effective date, ${escapeHtml(formatDate(source.pending_source_effective_date))}.</p>` : ''}</form>` : ''}
          ${parseFailed ? '<p class="parse-error">Fix and version the parser, then run the daily check again. This PDF cannot be published.</p>' : ''}
          ${source.status !== 'withdrawn' ? `<form method="post" action="/admin/timetable-reliability/sources/${Number(source.id)}/withdraw">${returnField}<input type="hidden" name="token" value="${actionToken(password, 'withdraw', withdrawIdentifier)}"><label>Withdrawal evidence<input name="note" required maxlength="500"></label><button class="danger" type="submit">Mark withdrawn and unpublish</button></form>` : ''}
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

function renderAdminPage({ sources, checkRuns, audit, samples, sectionGroups = [], query = {}, queues: suppliedQueues, operators: suppliedOperators, documentIssues, jobs = [] }, password) {
  const today = johannesburgDate();
  const queues = suppliedQueues || buildReviewQueues(sources, sectionGroups, query, source => sourceReviewState(source, today), today);
  const { options } = queues;
  const returnField = `<input type="hidden" name="return_query" value="${escapeHtml(new URLSearchParams(options).toString())}">`;
  const sourcePages = renderPagination(queues.sources, 'source_page', options, escapeHtml);
  const sectionPages = renderPagination(queues.sections, 'section_page', options, escapeHtml);
  const operators = suppliedOperators || [...new Set([...sources.map(source => source.operator), ...(sectionGroups.length ? ['GABS'] : [])])].filter(Boolean).sort();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Fika timetable reliability review</title>
  <style>:root{font-family:Inter,system-ui,sans-serif;color:#17211b;background:#f4f2ed}body{margin:0;padding:24px}main{max-width:1600px;margin:auto}section{background:#fff;border-radius:12px;box-shadow:0 2px 10px #17211b0d;margin:18px 0;padding:18px}.review-filters{display:flex;align-items:end;gap:12px;flex-wrap:wrap}.review-filters label{margin:0}.search-filter{flex:1;min-width:220px}.pagination{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:16px 0;font-size:14px}.pagination div{display:flex;gap:12px;align-items:center}.pagination [aria-disabled]{color:#647067}.section-review{border-top:1px solid #e2e6e3;padding:12px 0}.section-copy{border-left:3px solid #e2e6e3;margin:12px 0;padding:0 14px}.section-copy form{max-width:600px}.metrics{display:flex;gap:12px;flex-wrap:wrap}.metric{background:#eef3ef;border-radius:8px;padding:10px 14px}.bulk-action{align-items:end;background:#eef3ef;border-radius:8px;display:flex;gap:12px;margin-bottom:14px;padding:12px}.bulk-action label{flex:1;margin:0;max-width:420px}.table-wrap{overflow:auto}table{border-collapse:collapse;font-size:13px;width:100%}th,td{border-bottom:1px solid #e2e6e3;padding:9px;text-align:left;vertical-align:top}th{white-space:nowrap}td form{border-top:1px solid #eee;margin-top:8px;padding-top:8px}label{display:grid;font-size:12px;gap:4px;margin:6px 0}input,select,textarea{border:1px solid #abb7af;border-radius:5px;padding:7px}textarea{min-height:60px}button{border:0;border-radius:6px;color:white;cursor:pointer;font-weight:700;padding:8px 11px}button:disabled{background:#9ba39e;color:#eef0ef;cursor:not-allowed}.approve{background:#12643d}.danger{background:#9b2d2d}.parse-error{color:#9b2d2d}.status{border-radius:999px;display:inline-block;font-size:11px;font-weight:700;margin-top:5px;padding:3px 7px}.status.verified{background:#e4f5ea;color:#17683d}.status.changed_review_required{background:#fff1c9;color:#805b00}.status.withdrawn{background:#fbe4e4;color:#8e2525}.muted,.empty{color:#647067}pre{max-height:280px;overflow:auto;white-space:pre-wrap;width:420px}.audit-result{font-size:20px;font-weight:800}@media(max-width:800px){body{padding:10px}.bulk-action{align-items:stretch;flex-direction:column}}</style></head><body><main>
  <h1>Timetable reliability review</h1><p>Golden Arrow updates to existing trip times and dates can publish automatically. Structural changes and unresolved source conflicts need review.</p>
  <div class="metrics">${checkRuns.length ? checkRuns.map((run) => `<div class="metric"><strong>${escapeHtml(run.status)}</strong><br>${escapeHtml(formatDateTime(run.finished_at || run.started_at))}<br><small>${escapeHtml(run.sources_changed)} changed · ${escapeHtml(run.sources_failed)} failed</small>
      ${run.operator_results?.gabs_automation ? `<br><small>Automatic publishing ${run.operator_results.gabs_automation.publishing_enabled ? 'enabled' : 'disabled'} · ${escapeHtml(run.operator_results.gabs_automation.automatic || 0)} safe updates · ${escapeHtml(run.operator_results.gabs_automation.unchanged || 0)} unchanged · ${escapeHtml(run.operator_results.gabs_automation.scheduled || 0)} scheduled · ${escapeHtml(run.operator_results.gabs_automation.manual_review || 0)} need review · ${escapeHtml(run.operator_results.gabs_automation.failed || 0)} failed</small>` : ''}</div>`).join('') : '<p class="empty">No checks recorded.</p>'}</div>
  ${jobs.length ? `<section><h2>Recent publishing requests</h2><ul>${jobs.map(job => `<li><a href="/admin/timetable-reliability/jobs/${Number(job.id)}">Request ${Number(job.id)}</a> · ${escapeHtml(job.status)}</li>`).join('')}</ul></section>` : ''}
  <section aria-label="Review filters">${renderFilters(options, operators, escapeHtml)}
  <p class="muted">Routes needing a decision appear first. Matching routes retain sibling directions and PDF evidence.</p>
  <p><a href="#sources">Source registry</a> · <a href="#sections">Golden Arrow routes (${queues.sections.total})</a> · <a href="#audit">Weekly audit</a></p></section>
  <section id="sections"><h2>Golden Arrow routes</h2>${sectionPages}
  ${renderSectionReviews(queues.sections.items, { escapeHtml, actionToken, comparisonSummary, returnField, today }, password) || '<p class="empty">No timetable sections match these filters.</p>'}${sectionPages}</section>
  <section id="document-issues"><h2>Document check problems</h2>${(documentIssues || sources.filter(s => s.section_mode && (s.latest_check_error || s.document_issues?.length))).map(s => `<p><strong>Catalogue ${escapeHtml(s.source_key)}</strong>: ${escapeHtml(s.latest_check_error || s.document_issues.map(i => i.error).join('; '))}</p>`).join('') || '<p class="muted">No document check problems recorded.</p>'}</section>
  <section id="sources"><details><summary>Source registry and MyCiTi reviews</summary>${sourcePages}${renderSources(queues.sources.items, password, returnField)}${sourcePages}</details></section>
  <section id="audit"><h2>Weekly source-accuracy audit</h2><p>This compares Fika entries with captured operator PDFs. It is not a punctuality audit.</p>${renderAudit(audit, samples, password, returnField)}</section>
  </main></body></html>`;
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

function createTimetableReliabilityHandlers({ database, username, password }) {
  const authenticate = createAuthGuard(username, password);
  async function submit(req, res, action, payload, anchor = 'sources') {
    const job = await enqueuePublication(database, action, payload, reviewReturnUrl(req.body.return_query, anchor));
    res.redirect(303, `/admin/timetable-reliability/jobs/${job.id}`);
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
        const { rows } = await database.query(`SELECT id,action,status,error,created_at,return_url,payload->>'withdraw' AS withdrawn
          FROM timetable_publication_jobs WHERE id=$1;`, [req.params.id]);
        const job = rows[0];
        if (!job) return res.status(404).send('Publishing job not found.');
        const pending = ['queued','running'].includes(job.status);
        if (pending) res.set('Refresh', '2');
        const withdrawal = job.action.endsWith('_withdraw') || job.withdrawn === 'true';
        const label = { queued: 'Queued for publishing', running: 'Publishing timetable',
          succeeded: withdrawal ? 'Timetable withdrawn' : 'Timetable published', failed: 'Publishing failed' }[job.status];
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
        const [checkResult, auditResult, jobResult] = await Promise.all([
          database.query(`SELECT * FROM timetable_source_check_runs ORDER BY started_at DESC, id DESC LIMIT 5;`),
          database.query(`SELECT * FROM timetable_audit_runs WHERE status != 'cancelled' ORDER BY audit_week DESC, id DESC LIMIT 1;`),
          database.query(`SELECT id,status FROM timetable_publication_jobs ORDER BY id DESC LIMIT 10;`),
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
        let ids;
        try { ids = JSON.parse(req.body.candidate_ids); } catch { ids = null; }
        if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
          ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
          return res.status(400).send('Invalid bulk approval selection. Reload the review page.');
        }
        const { rows } = await database.query(`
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
        if (selectedRows.length !== ids.length) {
          return res.status(409).type('text/plain').send('The selected candidates changed. Reload the review page.');
        }
        const candidates = getBulkUnchangedCandidates(selectedRows);
        const identifier = bulkApprovalIdentifier(candidates);
        if (!candidates.length || !secureEqual(
          req.body.token,
          actionToken(password, 'bulk-approve-unchanged', identifier)
        )) {
          res.status(409).type('text/plain').send('The unchanged candidate list changed or the approval token is invalid. Reload the review page.');
          return;
        }

        await submit(req, res, 'bulk_approve', {
          candidates,
          reviewer,
          note: String(req.body.note || '').trim() || 'unchanged',
        });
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
