/**
 * The refresh outcome shown for a permit, worked out per portal (adapter). The worker writes one message for
 * every portal ("2 files left for the next refresh; Reviews, Tasks not fully read"), so a portal that simply does
 * not serve something (a county viewer that cannot render a file, a report with no workflow yet) read the same as
 * work our scraper still owes. This module reads what is stored, sorts each open item into
 *
 *   - outstanding: our side can still capture it (queued, retryable, over our size cap, a section read failed), or
 *   - portal limitation: the portal does not provide it, so retrying cannot help,
 *
 * and returns the permit progress the UI shows: Completed, Completed with portal limitations, Completed with
 * outstanding items (only our work), or Failed (untouched). It runs in the browser on stored rows, so it needs no
 * worker change. Arlington keeps its own logic (arlingtonRefreshStatus.ts), called unchanged.
 */

import { ARLINGTON_ADAPTER_KEY, arlingtonRefreshProgress, arlingtonSectionPortalLimit } from '@/lib/arlingtonRefreshStatus';
import type { PermitProgress } from '@/lib/permitSync';

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/** The three portals that share the ProjectDox adapter (and its file/report/section vocabulary). */
export const PROJECTDOX_ADAPTER_KEYS: ReadonlySet<string> = new Set(['dc-projectdox', 'montgomery-projectdox', 'pgc-eplan']);

export const MAX_CAPTURE_ATTEMPTS = 5;

export function usesPortalLimitRules(adapterKey: unknown): boolean {
  return PROJECTDOX_ADAPTER_KEYS.has(str(adapterKey));
}

/** What is known about one permit beyond the progress row. */
export interface RefreshEvidence {
  /** The portal's own status text (permits.status_raw). */
  statusRaw?: unknown;
  /** permits.review_cycle: empty until the portal opens a review. */
  reviewCycle?: unknown;
  /** permit_section_state rows. */
  sections: Row[];
  /** Current (not removed) permit_documents rows. Only non-stored rows are needed. */
  documents?: Row[];
  /** Current permit_reports rows. Only non-captured rows are needed. */
  reports?: Row[];
  /** report_keys whose stored rendering is the report server's own configuration error page. */
  viewerErrorReportKeys?: ReadonlySet<string>;
}

export type ItemClass = 'stored' | 'portal_limitation' | 'outstanding';

// ---- Files ------------------------------------------------------------------

const NOT_RENDERED = /portal_document_not_rendered/i;
const RETRIEVE_FILE_404 = /answered 404 \(RetrieveFile\)/i;

/** True when a failed file is one the portal itself cannot provide. Immediate: no retry count is waited for. */
export function isPortalLimitedDocument(adapterKey: unknown, doc: Row): boolean {
  if (doc.download_status !== 'failed') return false;
  const key = str(adapterKey);
  const error = str(doc.download_error);
  if (key === 'pgc-eplan') return NOT_RENDERED.test(error);
  if (key === 'montgomery-projectdox') return doc.download_permitted === false && RETRIEVE_FILE_404.test(error);
  return false;
}

export function classifyDocument(adapterKey: unknown, doc: Row): ItemClass {
  if (doc.download_status === 'stored' && str(doc.storage_path)) return 'stored';
  if (usesPortalLimitRules(adapterKey) && isPortalLimitedDocument(adapterKey, doc)) return 'portal_limitation';
  return 'outstanding';
}

type DocumentKind = 'pending' | 'retry' | 'exhausted' | 'oversize';

/**
 * Mirrors the worker's file states (deep/policy.js documentState): a file whose permission is unknown is not
 * counted; never attempted is pending; failed is retried until MAX_CAPTURE_ATTEMPTS.
 */
function openDocumentKind(doc: Row): DocumentKind | null {
  if (doc.download_permitted === null || doc.download_permitted === undefined) {
    if (doc.download_status !== 'failed' && doc.download_status !== 'deferred_oversize') return null;
  }
  if (doc.download_status === 'deferred_oversize') return 'oversize';
  if (doc.download_status === 'failed') {
    const error = str(doc.download_error);
    if (/deferred_/i.test(error)) return 'pending';
    return Number(doc.capture_attempts ?? 0) >= MAX_CAPTURE_ATTEMPTS ? 'exhausted' : 'retry';
  }
  return 'pending';
}

// ---- Reports ----------------------------------------------------------------

export type ReportLimit = 'parameters' | 'needs_workflow' | 'viewer_error';

/**
 * Why the portal cannot give this report, or null when it can (or we simply have not captured it).
 * `viewer_error` needs the report server's configuration-error page to be confirmed in the stored content.
 */
export function reportPortalLimit(report: Row, viewerErrorReportKeys?: ReadonlySet<string>): ReportLimit | null {
  if (report.content_status === 'captured') return null;
  const error = str(report.content_error);
  if (error.startsWith('parameters_required')) return 'parameters';
  if (error.startsWith('report_needs_workflow')) return 'needs_workflow';
  if (/report rendered without an exported file/i.test(error) && viewerErrorReportKeys?.has(str(report.report_key))) return 'viewer_error';
  return null;
}

export function classifyReport(adapterKey: unknown, report: Row, viewerErrorReportKeys?: ReadonlySet<string>): ItemClass {
  if (report.content_status === 'captured') return 'stored';
  if (usesPortalLimitRules(adapterKey) && reportPortalLimit(report, viewerErrorReportKeys)) return 'portal_limitation';
  return 'outstanding';
}

/** The report server's own error page, as stored in the report content. */
export const VIEWER_ERROR_TEXT = /Report Viewer Configuration Error|Report Viewer Web Control HTTP Handler/i;

// ---- Sections ---------------------------------------------------------------

const INCOMPLETE = new Set(['partial', 'failed', 'suspect_empty']);
const NOT_FULLY_READ = /^(.+) not fully read$/;

const SECTION_OF_LABEL: Record<string, string> = {
  Status: 'status', Info: 'info', Files: 'files', Tasks: 'tasks', Workflows: 'workflows', Reviews: 'reviews', Reports: 'reports',
};
const LABEL_OF_SECTION: Record<string, string> = Object.fromEntries(Object.entries(SECTION_OF_LABEL).map(([label, key]) => [key, label]));
/** Worker order (SECTION_LABELS). */
const SECTION_ORDER = ['status', 'reviews', 'files', 'tasks', 'workflows', 'info', 'reports'];

const NO_REVIEW_TABLE = /no Review Comments table/i;
const NO_TASK_ROWS = /tasks tab has no task rows/i;
const UPLOAD_STATUS = /^\s*applicant\s+(re-?\s?)?upload/i;

export type SectionClass = 'ok' | 'portal_limitation' | 'outstanding';

export interface SectionVerdict {
  section: string;
  cls: SectionClass;
  /** Plain-language reason, set for portal limitations. */
  reason?: string;
}

export function classifySection(adapterKey: unknown, section: string, row: Row | undefined, evidence: Pick<RefreshEvidence, 'statusRaw' | 'reviewCycle' | 'viewerErrorReportKeys'>): SectionVerdict {
  const status = str(row?.status) || 'failed';
  if (!INCOMPLETE.has(status)) return { section, cls: 'ok' };
  if (str(adapterKey) === ARLINGTON_ADAPTER_KEY) {
    const reason = arlingtonSectionPortalLimit(section, row);
    return reason ? { section, cls: 'portal_limitation', reason } : { section, cls: 'outstanding' };
  }
  if (!usesPortalLimitRules(adapterKey)) return { section, cls: 'outstanding' };
  const key = str(adapterKey);
  const error = str(row?.last_error);
  if (section === 'reviews') {
    const items = Number(row?.item_count ?? 0);
    if (status === 'partial' && items > 0) return { section, cls: 'portal_limitation', reason: 'Reviews: comments captured; the portal count differs from what it lists' };
    if (status === 'partial' && evidence.viewerErrorReportKeys && evidence.viewerErrorReportKeys.size > 0) {
      return { section, cls: 'portal_limitation', reason: 'Reviews: the portal comments report shows a server error' };
    }
    if (key === 'pgc-eplan' && status === 'failed' && NO_REVIEW_TABLE.test(error) && (UPLOAD_STATUS.test(str(evidence.statusRaw)) || isEmptyCycle(evidence.reviewCycle))) {
      return { section, cls: 'portal_limitation', reason: 'Reviews: no review cycle on the portal yet' };
    }
  }
  if (section === 'tasks' && key === 'pgc-eplan' && status === 'failed' && NO_TASK_ROWS.test(error)) {
    return { section, cls: 'portal_limitation', reason: 'Tasks: the portal lists no tasks for this account' };
  }
  return { section, cls: 'outstanding' };
}

function isEmptyCycle(v: unknown): boolean {
  const s = str(v).trim();
  return s === '' || s === '0';
}

// ---- Evaluation -------------------------------------------------------------

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface RefreshEvaluation {
  /** Lines naming only work still owed on our side. */
  outstanding: string[];
  /** Lines naming what the portal does not provide (informational). */
  portalLimits: string[];
  /** Counts used to correct the shown files/reports counts. */
  portalFiles: number;
  portalReports: number;
  /** Section keys by class, for the detail page tabs. */
  outstandingSections: string[];
  portalSections: string[];
}

/**
 * Sorts a permit's open items. `workerParts` are the pieces of the worker's message; the pieces this module can
 * recompute from stored rows are replaced by its own lines, and any other piece is kept as outstanding.
 */
export function evaluateRefresh(adapterKey: unknown, evidence: RefreshEvidence, workerParts: string[] = []): RefreshEvaluation {
  const out: RefreshEvaluation = { outstanding: [], portalLimits: [], portalFiles: 0, portalReports: 0, outstandingSections: [], portalSections: [] };
  const known = (p: string) =>
    /^\d+ files? left for the next refresh$/.test(p) ||
    /^\d+ files? failed and will be retried$/.test(p) ||
    /^\d+ files? (is|are) too large to capture$/.test(p) ||
    /^\d+ reports? not captured yet$/.test(p) ||
    NOT_FULLY_READ.test(p);
  const unreadPart = workerParts.find((p) => NOT_FULLY_READ.test(p));
  const unread = unreadPart ? NOT_FULLY_READ.exec(unreadPart)![1].split(', ').map((label) => SECTION_OF_LABEL[label] ?? label.toLowerCase()) : [];

  // Files
  const counts: Record<DocumentKind, number> = { pending: 0, retry: 0, exhausted: 0, oversize: 0 };
  for (const d of evidence.documents ?? []) {
    if (d.removed_at) continue;
    const cls = classifyDocument(adapterKey, d);
    if (cls === 'stored') continue;
    if (cls === 'portal_limitation') { out.portalFiles += 1; continue; }
    const kind = openDocumentKind(d);
    if (kind) counts[kind] += 1;
  }
  if (counts.pending) out.outstanding.push(`${plural(counts.pending, 'file', 'files')} left for the next refresh`);
  if (counts.retry) out.outstanding.push(`${plural(counts.retry, 'file', 'files')} failed and will be retried`);
  if (counts.exhausted) out.outstanding.push(`${plural(counts.exhausted, 'file', 'files')} failed after repeated attempts`);
  if (counts.oversize) out.outstanding.push(`${counts.oversize === 1 ? '1 file is' : `${counts.oversize} files are`} too large to capture`);

  // Reports
  let reportsOpen = 0;
  const reportLimits: Record<ReportLimit, number> = { parameters: 0, needs_workflow: 0, viewer_error: 0 };
  for (const r of evidence.reports ?? []) {
    if (r.removed_at) continue;
    const cls = classifyReport(adapterKey, r, evidence.viewerErrorReportKeys);
    if (cls === 'stored') continue;
    if (cls === 'portal_limitation') {
      const why = reportPortalLimit(r, evidence.viewerErrorReportKeys);
      if (why) reportLimits[why] += 1;
      out.portalReports += 1;
      continue;
    }
    reportsOpen += 1;
  }
  if (reportsOpen) out.outstanding.push(`${plural(reportsOpen, 'report', 'reports')} not captured yet`);

  // Sections: only those the worker listed as not fully read and that are still incomplete in storage.
  const stored = new Map(evidence.sections.map((row) => [str(row.section), row]));
  const verdicts = SECTION_ORDER.filter((s) => unread.includes(s)).map((s) => classifySection(adapterKey, s, stored.get(s), evidence));
  const extraUnread = unread.filter((s) => !SECTION_ORDER.includes(s));
  const openSections = verdicts.filter((v) => v.cls === 'outstanding').map((v) => v.section);
  out.outstandingSections = openSections;
  out.portalSections = verdicts.filter((v) => v.cls === 'portal_limitation').map((v) => v.section);
  const sectionLabels = [...openSections.map((s) => LABEL_OF_SECTION[s] ?? s), ...extraUnread.map((s) => LABEL_OF_SECTION[s] ?? s)];
  if (sectionLabels.length) out.outstanding.push(`${sectionLabels.join(', ')} not fully read`);

  // Anything the worker said that this module cannot recompute stays outstanding, in the worker's words.
  for (const p of workerParts) if (!known(p)) out.outstanding.push(p);

  // Portal limitations, in plain language.
  if (out.portalFiles) out.portalLimits.push(`${plural(out.portalFiles, 'file', 'files')} the portal could not render or serve`);
  if (reportLimits.parameters) out.portalLimits.push(`${plural(reportLimits.parameters, 'report', 'reports')} that ${reportLimits.parameters === 1 ? 'needs' : 'need'} extra parameters on the portal`);
  if (reportLimits.needs_workflow) out.portalLimits.push(`${plural(reportLimits.needs_workflow, 'report', 'reports')} the portal lists without a workflow yet`);
  if (reportLimits.viewer_error) out.portalLimits.push(`${plural(reportLimits.viewer_error, 'report', 'reports')} the portal's report viewer cannot render (server configuration error)`);
  for (const v of verdicts) if (v.cls === 'portal_limitation' && v.reason) out.portalLimits.push(v.reason);
  return out;
}

function workerParts(progress: PermitProgress): string[] {
  return (progress.message ?? '').split('; ').map((p) => p.trim()).filter(Boolean);
}

/**
 * The progress the UI shows for a permit. Only a permit the worker finished "with warnings" is re-evaluated; every
 * other phase, and every portal this module has no rules for, is returned unchanged. Arlington delegates to its own
 * evaluator.
 */
export function permitRefreshProgress(
  adapterKey: unknown,
  progress: PermitProgress | null | undefined,
  evidence: RefreshEvidence | null | undefined,
): PermitProgress | null {
  if (!progress) return null;
  if (str(adapterKey) === ARLINGTON_ADAPTER_KEY) return evidence ? arlingtonRefreshProgress(progress, evidence.sections) : progress;
  if (progress.phase !== 'completed_with_warnings' || !usesPortalLimitRules(adapterKey) || !evidence) return progress;
  const result = evaluateRefresh(adapterKey, evidence, workerParts(progress));
  const counts = {
    files_failed: progress.files_failed === null ? null : Math.max(0, progress.files_failed - result.portalFiles),
    reports_failed: progress.reports_failed === null ? null : Math.max(0, progress.reports_failed - result.portalReports),
  };
  const portalNote = result.portalLimits.length ? `Not available from the portal: ${result.portalLimits.join('; ')}` : null;
  if (result.outstanding.length) {
    return { ...progress, ...counts, phase: 'completed_with_warnings', message: result.outstanding.join('; '), portal_note: portalNote };
  }
  if (result.portalLimits.length) {
    return { ...progress, ...counts, phase: 'completed_with_portal_limits', message: portalNote, portal_note: null };
  }
  return { ...progress, ...counts, phase: 'completed', message: null, portal_note: null };
}

/** Every stored section's verdict, independent of the last worker message. */
export function evaluateSectionVerdicts(adapterKey: unknown, evidence: RefreshEvidence): SectionVerdict[] {
  const stored = new Map(evidence.sections.map((row) => [str(row.section), row]));
  return SECTION_ORDER.filter((s) => stored.has(s)).map((s) => classifySection(adapterKey, s, stored.get(s), evidence));
}

/** Section keys the portal limits (informational), for the detail page tabs. */
export function portalLimitedSections(adapterKey: unknown, evidence: RefreshEvidence): Set<string> {
  return new Set(evaluateSectionVerdicts(adapterKey, evidence).filter((v) => v.cls === 'portal_limitation').map((v) => v.section));
}
