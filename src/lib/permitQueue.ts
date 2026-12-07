/**
 * Permit Queue (D-064): the single central permit interface at /permit-queue, organised like the
 * DC ProjectDox portal. Pure helpers only (filtering, paging, file tree, view gating, review grouping),
 * so the pages and the tests share one definition. Data access stays in centralPermits.ts.
 */
import type { PermitListRow } from '@/lib/centralPermits';
import { classifyDocument, classifyReport, reportPortalLimit, usesPortalLimitRules } from '@/lib/permitRefreshStatus';

type Row = Record<string, unknown>;

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

export const PERMIT_QUEUE_PATH = '/permit-queue';

export function permitQueuePath(permitId?: string | null): string {
  return permitId ? `${PERMIT_QUEUE_PATH}/${encodeURIComponent(permitId)}` : PERMIT_QUEUE_PATH;
}

/** Detail tabs in the order the DC portal shows them. */
export const PERMIT_QUEUE_TABS = ['tasks', 'files', 'status', 'info', 'reports', 'reviews'] as const;
export type PermitQueueTab = (typeof PERMIT_QUEUE_TABS)[number];

export const PERMIT_QUEUE_TAB_LABELS: Record<PermitQueueTab, string> = {
  tasks: 'Tasks',
  files: 'Files',
  status: 'Status',
  info: 'Info',
  reports: 'Reports',
  reviews: 'Reviews',
};

/** Arlington Accela names for the same six tabs. Other adapters keep the DC labels. */
export const ARLINGTON_TAB_LABELS: Record<PermitQueueTab, string> = {
  tasks: 'Processing Status',
  files: 'Documents',
  status: 'Record Status',
  info: 'Record Details',
  reports: 'Reports',
  reviews: 'Review Comments',
};

export function queueTabLabel(adapterKey: unknown, tab: PermitQueueTab): string {
  return String(adapterKey ?? '') === 'arlington-accela' ? ARLINGTON_TAB_LABELS[tab] : PERMIT_QUEUE_TAB_LABELS[tab];
}

// ---- List: filters and paging ----------------------------------------------

export type LinkedFilter = 'all' | 'linked' | 'unlinked';

export interface QueueFilters {
  /** `all`, or a value from queueSourceOptions(). */
  source: string;
  linked: LinkedFilter;
}

export const DEFAULT_QUEUE_FILTERS: QueueFilters = { source: 'all', linked: 'all' };

/** One filter value per jurisdiction + adapter pair, so two adapters for one city stay apart. */
export function queueSourceKey(row: Pick<PermitListRow, 'adapter_key' | 'jurisdiction'>): string {
  return `${row.adapter_key}::${row.jurisdiction ?? ''}`;
}

export function queueSourceOptions(
  rows: PermitListRow[],
  sources: Array<Pick<PermitListRow, 'adapter_key' | 'jurisdiction'>> = [],
): Array<{ value: string; label: string }> {
  const seen = new Map<string, string>();
  for (const r of rows) {
    const key = queueSourceKey(r);
    if (!seen.has(key)) seen.set(key, r.jurisdiction ? `${r.jurisdiction} (${r.adapter_key})` : r.adapter_key);
  }
  const adaptersWithRows = new Set(rows.map((r) => r.adapter_key));
  for (const s of sources) {
    if (!s.adapter_key || adaptersWithRows.has(s.adapter_key)) continue;
    const key = queueSourceKey(s);
    if (!seen.has(key)) seen.set(key, s.jurisdiction ? `${s.jurisdiction} (${s.adapter_key})` : s.adapter_key);
  }
  return [...seen.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
}

export function filterQueueRows(rows: PermitListRow[], linkCounts: ReadonlyMap<string, number>, filters: QueueFilters): PermitListRow[] {
  return rows.filter((r) => {
    if (filters.source !== 'all' && queueSourceKey(r) !== filters.source) return false;
    const linked = (linkCounts.get(r.id) ?? 0) > 0;
    if (filters.linked === 'linked' && !linked) return false;
    if (filters.linked === 'unlinked' && linked) return false;
    return true;
  });
}

export function paginate<T>(rows: T[], page: number, pageSize: number): { rows: T[]; page: number; pages: number; total: number } {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return { rows: rows.slice((current - 1) * pageSize, current * pageSize), page: current, pages, total };
}

// ---- Files: view gating, versions and the folder tree ------------------------

export type DocumentViewState = 'viewable' | 'not_downloadable' | 'not_captured';

/**
 * A file opens only when its binary is in the private bucket (D-058): `download_status = 'stored'`
 * with a storage path. A folder the portal marks non-downloadable is said so; everything else is
 * not captured. There is never a portal link or a placeholder viewer.
 */
export function documentViewState(doc: Row): DocumentViewState {
  if (doc.download_status === 'stored' && str(doc.storage_path)) return 'viewable';
  // A recorded failure is a failed capture even when the folder is marked non-downloadable.
  if (doc.download_status === 'failed') return 'not_captured';
  if (doc.download_permitted === false || doc.download_status === 'not_permitted') return 'not_downloadable';
  return 'not_captured';
}

export const DOCUMENT_VIEW_LABEL: Record<DocumentViewState, string> = {
  viewable: 'Stored',
  not_downloadable: 'Not downloadable on portal',
  not_captured: 'Not captured',
};

const PORTAL_RENDER_MESSAGE = "Document could not be rendered by the Prince George's County portal. No downloadable content was available.";
const PORTAL_NOT_SERVED_MESSAGE = "The portal could not provide this file (it answered \"not found\"). No copy is available.";
const DEFERRED_STREAK_MESSAGE = "This file was not opened. Earlier files failed in the county viewer, and this one stays queued.";
const DEFERRED_BUDGET_MESSAGE = "This file was not opened because the permit's file pass reached its time limit. It stays queued.";
const OVERSIZE_MESSAGE = "Too large to capture. The file is over our capture size limit.";
const QUEUED_MESSAGE = "Not downloaded yet. It stays queued for the next refresh.";

/** What a file row reads: the three view states plus the captures that are queued, too large or portal-limited. */
export type DocumentCopyState = DocumentViewState | 'queued' | 'too_large' | 'portal_unavailable';

/**
 * A view-only ProjectDox file (no download control) that was never attempted is waiting for the viewer capture;
 * it is not "not downloadable". Other portals keep the generic wording (`adapterKey` unset keeps it everywhere).
 */
export function documentCopyState(doc: Row, adapterKey?: unknown): DocumentCopyState {
  const view = documentViewState(doc);
  if (view === 'viewable') return view;
  const error = str(doc.download_error);
  if (doc.download_status === 'failed') {
    if (/portal_document_not_rendered/i.test(error)) return 'portal_unavailable';
    if (doc.download_permitted === false && /answered 404 \(RetrieveFile\)/i.test(error)) return 'portal_unavailable';
    return 'not_captured';
  }
  if (doc.download_status === 'deferred_oversize') return 'too_large';
  if (usesPortalLimitRules(adapterKey) && !Number(doc.capture_attempts ?? 0) && !error) return 'queued';
  return view;
}

/** The files table copy for a row. A classified portal failure replaces the generic captured/downloadable label. */
export function documentCopyLabel(doc: Row, adapterKey?: unknown): string {
  if (documentViewState(doc) === 'viewable') return DOCUMENT_VIEW_LABEL.viewable;
  const error = str(doc.download_error);
  if (/portal_document_not_rendered/i.test(error)) return PORTAL_RENDER_MESSAGE;
  if (/deferred_after_repeated_portal_render/i.test(error)) return DEFERRED_STREAK_MESSAGE;
  if (/deferred_permit_file_budget/i.test(error)) return DEFERRED_BUDGET_MESSAGE;
  const state = documentCopyState(doc, adapterKey);
  if (state === 'portal_unavailable') return PORTAL_NOT_SERVED_MESSAGE;
  if (state === 'too_large') return OVERSIZE_MESSAGE;
  if (state === 'queued') return QUEUED_MESSAGE;
  return DOCUMENT_VIEW_LABEL[documentViewState(doc)];
}

// ---- Content capture pills (D-086) --------------------------------------------

export interface ContentPill {
  label: string;
  /** `default` (grey): everything not stored is something the portal does not provide. */
  tone: 'good' | 'warn' | 'default';
}

/**
 * "9 of 72 files stored · 61 pending · 2 too large": what is stored, not whether the metadata read worked. With an
 * `adapterKey` that has portal-limit rules, files the portal cannot provide are counted apart ("3 unavailable on
 * portal") and are not amber.
 */
export function filesContentPill(documents: Row[], adapterKey?: unknown): ContentPill | null {
  const docs = documents.filter((d) => !d.removed_at);
  if (!docs.length) return null;
  const stored = docs.filter((d) => documentViewState(d) === 'viewable').length;
  const deferred = docs.filter((d) => d.download_status === 'deferred_oversize').length;
  const portal = docs.filter((d) => classifyDocument(adapterKey, d) === 'portal_limitation').length;
  const pending = docs.length - stored - deferred - portal;
  const parts = [`${stored} of ${docs.length} files stored`];
  if (pending) parts.push(`${pending} pending`);
  if (deferred) parts.push(`${deferred} too large`);
  if (portal) parts.push(`${portal} unavailable on portal`);
  const tone = stored === docs.length ? 'good' : pending || deferred ? 'warn' : 'default';
  return { label: parts.join(' · '), tone };
}

/** "4 of 5 reports": report contents captured out of the reports the portal lists; portal-limited ones are named apart. */
export function reportsContentPill(reports: Row[], adapterKey?: unknown, viewerErrorReportKeys?: ReadonlySet<string>): ContentPill | null {
  const list = reports.filter((r) => !r.removed_at);
  if (!list.length) return null;
  const captured = list.filter((r) => r.content_status === 'captured').length;
  const portal = list.filter((r) => classifyReport(adapterKey, r, viewerErrorReportKeys) === 'portal_limitation').length;
  const label = `${captured} of ${list.length} reports${portal ? ` · ${portal} unavailable on portal` : ''}`;
  const tone = captured === list.length ? 'good' : captured + portal === list.length ? 'default' : 'warn';
  return { label, tone };
}

export interface FileGroup {
  key: string;
  /** Highest version first. */
  versions: Row[];
  latest: Row;
}

export interface FileGroupOptions {
  /**
   * Two rows with one name in one folder and the same version (or none) are two files, not versions of one file.
   * Arlington lists such rows (two Review Results letters with one name and one date); ProjectDox does not use this.
   */
  keepSameVersion?: boolean;
}

/** ProjectDox issues a new file id per version; versions of one drawing share folder and file name. */
export function groupFileVersions(documents: Row[], options: FileGroupOptions = {}): FileGroup[] {
  const groups = new Map<string, Row[]>();
  for (const d of documents) {
    const name = str(d.original_file_name) || str(d.file_name) || str(d.portal_file_id);
    const base = `${str(d.portal_folder_id)}::${name.toLowerCase()}`;
    let key = base;
    if (options.keepSameVersion) {
      for (let n = 1; (groups.get(key) ?? []).some((have) => str(have.version) === str(d.version)); n += 1) key = `${base}#${n}`;
    }
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  return [...groups.entries()]
    .map(([key, list]) => {
      const versions = [...list].sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0));
      return { key, versions, latest: versions[0] };
    })
    .sort((a, b) => str(a.latest.file_name).localeCompare(str(b.latest.file_name)));
}

export interface FolderNode {
  folder: Row;
  children: FolderNode[];
  files: FileGroup[];
  /** Files in this folder and every sub-folder (latest versions). */
  totalFiles: number;
}

/**
 * Folder tree from `parent_portal_folder_id`. Folders whose parent is unknown become roots, and a
 * parent cycle is cut, so every folder is shown exactly once. Files without a known folder are
 * returned separately.
 */
export function buildFolderTree(folders: Row[], documents: Row[], options: FileGroupOptions = {}): { roots: FolderNode[]; unfiled: FileGroup[] } {
  const byId = new Map(folders.map((f) => [str(f.portal_folder_id), f]));
  const docsByFolder = new Map<string, Row[]>();
  const unfiledDocs: Row[] = [];
  for (const d of documents) {
    const fid = str(d.portal_folder_id);
    if (fid && byId.has(fid)) docsByFolder.set(fid, [...(docsByFolder.get(fid) ?? []), d]);
    else unfiledDocs.push(d);
  }
  const childIds = new Map<string, string[]>();
  const roots: string[] = [];
  for (const f of folders) {
    const id = str(f.portal_folder_id);
    const parent = str(f.parent_portal_folder_id);
    if (parent && parent !== id && byId.has(parent)) childIds.set(parent, [...(childIds.get(parent) ?? []), id]);
    else roots.push(id);
  }
  const placed = new Set<string>();
  const build = (id: string): FolderNode | null => {
    if (placed.has(id)) return null;
    placed.add(id);
    const children = (childIds.get(id) ?? [])
      .map(build)
      .filter((n): n is FolderNode => n !== null)
      .sort((a, b) => str(a.folder.name).localeCompare(str(b.folder.name)));
    const files = groupFileVersions(docsByFolder.get(id) ?? [], options);
    return { folder: byId.get(id) as Row, children, files, totalFiles: files.length + children.reduce((n, c) => n + c.totalFiles, 0) };
  };
  const nodes = roots.map(build).filter((n): n is FolderNode => n !== null);
  // Folders only reachable through a parent cycle.
  for (const f of folders) {
    const node = build(str(f.portal_folder_id));
    if (node) nodes.push(node);
  }
  nodes.sort((a, b) => str(a.folder.name).localeCompare(str(b.folder.name)));
  return { roots: nodes, unfiled: groupFileVersions(unfiledDocs, options) };
}

/**
 * "N of M stored" for one folder: N is the stored copies among the folder's own file rows (every
 * version, since the portal lists each version as a file), M is the count the portal lists for the
 * folder, or the rows we hold when the portal gave none.
 */
export function folderStoredCounts(node: FolderNode): { stored: number; listed: number } {
  const rows = node.files.flatMap((g) => g.versions);
  const stored = rows.filter((d) => documentViewState(d) === 'viewable').length;
  const portal = node.folder.files_count;
  const listed = portal === null || portal === undefined || portal === '' ? rows.length : Number(portal);
  return { stored, listed: Number.isFinite(listed) ? Math.max(listed, stored) : rows.length };
}

// ---- Reports: content gating -------------------------------------------------

export type ReportContentState = 'captured' | 'failed' | 'not_captured';

/**
 * Report content exists only after the deep-capture migration (D-067). Before it is applied the
 * columns are missing, which reads as not captured.
 */
export function reportContentState(report: Row): ReportContentState {
  if (report.content_status === 'captured' && str(report.latest_content_id)) return 'captured';
  if (report.content_status === 'failed') return 'failed';
  return 'not_captured';
}

export const REPORT_CONTENT_LABEL: Record<ReportContentState, string> = {
  captured: 'Captured',
  failed: 'Capture failed',
  not_captured: 'Not captured',
};

/**
 * Parameter prompts stored as `parameters_required` or `parameters_required:APNO,Start Date:`.
 * null when the report failed for another reason. An empty list means the portal asked for
 * parameters but the field names were not on the page.
 */
export function reportParameterNames(error: unknown): string[] | null {
  const raw = str(error);
  if (!raw || !raw.startsWith('parameters_required')) return null;
  if (raw === 'parameters_required') return [];
  if (!raw.startsWith('parameters_required:')) return null;
  return [...new Set(
    raw.slice('parameters_required:'.length)
      .split(',')
      .map((name) => name.replace(/:\s*$/, '').trim())
      .filter(Boolean),
  )];
}

/** Content-column wording. A parameter prompt, a missing workflow or a report-server error is not a failed import. */
export function reportContentLabel(report: Row, viewerErrorReportKeys?: ReadonlySet<string>): string {
  const names = reportContentState(report) === 'failed' ? reportParameterNames(report.content_error) : null;
  if (names) {
    const list = names.length ? ` (${names.join(', ')})` : '';
    return `Needs extra parameters${list}. Not imported.`;
  }
  if (reportContentState(report) === 'failed') {
    const limit = reportPortalLimit(report, viewerErrorReportKeys);
    if (limit === 'needs_workflow') return 'Not available yet. The portal lists this report without a workflow.';
    if (limit === 'viewer_error') return "Not available from the portal. Its report viewer shows a server configuration error.";
  }
  return REPORT_CONTENT_LABEL[reportContentState(report)];
}

/** Structured rows from an Excel export: an array of objects or of arrays. Anything else yields none. */
export function reportTable(rows: unknown): { columns: string[]; body: string[][] } {
  if (!Array.isArray(rows) || !rows.length) return { columns: [], body: [] };
  if (rows.every((r) => Array.isArray(r))) {
    const [head, ...rest] = rows as unknown[][];
    return { columns: head.map(str), body: rest.map((r) => r.map(str)) };
  }
  const objects = rows.filter((r): r is Row => !!r && typeof r === 'object' && !Array.isArray(r));
  const columns = [...new Set(objects.flatMap((o) => Object.keys(o)))];
  return {
    columns,
    body: objects.map((o) => columns.map((c) => {
      const v = o[c];
      return v !== null && typeof v === 'object' ? JSON.stringify(v) : str(v);
    })),
  };
}

// ---- Reviews: cycle → department → comment cards ------------------------------

export interface ReviewCard {
  comment: Row;
  /** Responses in portal order. */
  thread: Row[];
}

export interface ReviewDepartmentGroup {
  department: string;
  cards: ReviewCard[];
  unresolved: number;
}

export interface ReviewCycleGroup {
  cycle: string;
  departments: ReviewDepartmentGroup[];
  total: number;
  unresolved: number;
}

export const isUnresolved = (status: unknown): boolean => {
  const s = str(status).trim();
  if (/^(unresolved|not met)$/i.test(s)) return true;
  return /\bopen\b/i.test(s) && !/\bresolved\b/i.test(s);
};

/** Newest cycle first, departments alphabetically, comments by reference number. */
export function groupReviews(comments: Row[], responses: Row[]): ReviewCycleGroup[] {
  const threads = new Map<string, Row[]>();
  for (const r of responses) {
    const k = str(r.comment_key);
    threads.set(k, [...(threads.get(k) ?? []), r]);
  }
  for (const list of threads.values()) list.sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));

  const cycles = new Map<string, Map<string, Row[]>>();
  for (const c of comments) {
    const cycle = str(c.cycle) || '?';
    const dept = str(c.department) || 'General';
    const depts = cycles.get(cycle) ?? new Map<string, Row[]>();
    depts.set(dept, [...(depts.get(dept) ?? []), c]);
    cycles.set(cycle, depts);
  }
  const cycleOrder = (c: string) => (c === '?' ? -Infinity : Number(c));
  return [...cycles.entries()]
    .sort(([a], [b]) => cycleOrder(b) - cycleOrder(a))
    .map(([cycle, depts]) => {
      const departments = [...depts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([department, list]) => {
          const cards = [...list]
            .sort((a, b) => Number(a.ref_number ?? Infinity) - Number(b.ref_number ?? Infinity))
            .map((comment) => ({ comment, thread: threads.get(str(comment.portal_comment_key)) ?? [] }));
          return { department, cards, unresolved: list.filter((c) => isUnresolved(c.status)).length };
        });
      return {
        cycle,
        departments,
        total: departments.reduce((n, d) => n + d.cards.length, 0),
        unresolved: departments.reduce((n, d) => n + d.unresolved, 0),
      };
    });
}
