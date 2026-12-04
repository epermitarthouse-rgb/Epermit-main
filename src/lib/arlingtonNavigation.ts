/**
 * Which Accela record sections one Arlington permit offers on the portal, and what state each is in.
 * The scraper stores what it saw in the status snapshot (payload.navigation). Captures made before that
 * do not have it, so the state is derived from the stored rows; a section with no evidence either way
 * is not invented. History and Diagnostics are PermitPilot views and are never portal sections.
 */

import { currentRows, type PermitDetail } from '@/lib/centralPermits';
import { snapshotsFor } from '@/lib/permitSections';

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));

export const ARLINGTON_SECTION_KEYS = [
  'record_details',
  'processing_status',
  'related_records',
  'attachments',
  'inspections',
  'payments',
  'plan_review',
] as const;
export type ArlingtonSectionKey = (typeof ARLINGTON_SECTION_KEYS)[number];

/**
 * available     the portal offers the section and it was read
 * empty         the portal offers the section and said it lists nothing
 * unavailable   the portal does not offer the section for this record
 * inaccessible  the portal offers the section, but it did not open on the last read
 * not_captured  no stored read says either way
 */
export const ARLINGTON_SECTION_STATES = ['available', 'empty', 'unavailable', 'inaccessible', 'not_captured'] as const;
export type ArlingtonSectionState = (typeof ARLINGTON_SECTION_STATES)[number];

export interface ArlingtonSection {
  key: ArlingtonSectionKey;
  label: string;
  /** Record Info menu item, or a top-level record tab. */
  menu: 'record_info' | 'tab';
  state: ArlingtonSectionState;
  /** Listed in the record navigation. */
  shown: boolean;
  /** Stored rows exist for the section, listed now or captured earlier. */
  hasData: boolean;
  /** The portal does not offer the section now, and earlier captures are kept. */
  historical: boolean;
  reason: string;
}

const LABELS: Record<ArlingtonSectionKey, string> = {
  record_details: 'Record Details',
  processing_status: 'Processing Status',
  related_records: 'Related Records',
  attachments: 'Attachments',
  inspections: 'Inspections',
  payments: 'Payments',
  plan_review: 'Plan Review',
};

const MENU: Record<ArlingtonSectionKey, ArlingtonSection['menu']> = {
  record_details: 'record_info',
  processing_status: 'record_info',
  related_records: 'record_info',
  attachments: 'record_info',
  inspections: 'record_info',
  payments: 'tab',
  plan_review: 'tab',
};

// ---- Stored rows shared with the record view ---------------------------------

export function infoGroups(snapshots: Row[]): Row[] {
  const payload = snapshotsFor(snapshots, 'info')[0]?.payload;
  if (!payload || typeof payload !== 'object') return [];
  const groups = (payload as Row).groups;
  return Array.isArray(groups) ? (groups as Row[]) : [];
}

export function groupTitle(group: Row): string {
  return str(group.title);
}

export function isRelated(group: Row): boolean {
  return /related records/i.test(groupTitle(group));
}

export function isProjectInfo(group: Row): boolean {
  return /project information/i.test(groupTitle(group));
}

export function isPayment(group: Row): boolean {
  return /payment|fee/i.test(groupTitle(group));
}

/** The capture sometimes stores the ePlan project-info form in a Related Records row. */
function isProjectInfoDump(value: string): boolean {
  return value.length > 160 || /projec\s*info|is the work in a residential|\bCNT_\d|\bqty_dflu/i.test(value);
}

export function relatedConfirmedEmpty(groups: Row[]): boolean {
  return groups.some((group) => isRelated(group) && group.confirmedEmpty === true);
}

export function relatedRecordRows(group: Row): Row[] {
  const rows = Array.isArray(group.rows) ? (group.rows as Row[]) : [];
  return rows.filter((row) => {
    const permitNumber = str(row.permitNumber).trim();
    const recordType = str(row.recordType).trim();
    const moduleName = str(row.module).trim();
    const status = str(row.statusRaw).trim();
    const date = str(row.dateRaw).trim();
    if (!permitNumber || permitNumber.length > 40) return false;
    return ![permitNumber, recordType, moduleName, status, date].some(isProjectInfoDump);
  });
}

export function isEplanFolder(folder: Row): boolean {
  return str(folder.portal_folder_id).startsWith('eplan') || /eplan/i.test(str(folder.name));
}

export function isEplanDoc(doc: Row, eplanFolderIds: Set<string>): boolean {
  return eplanFolderIds.has(str(doc.portal_folder_id)) || str(doc.portal_file_id).startsWith('eplan');
}

export function eplanFolderIds(folders: Row[]): Set<string> {
  return new Set(folders.filter(isEplanFolder).map((folder) => str(folder.portal_folder_id)));
}

/** Processing-status rows; inspections are stored as tasks of the Inspections workflow. */
export function inspectionRows(tasks: Row[]): Row[] {
  return currentRows(tasks).filter((task) => str(task.workflow_portal_id) === 'Inspections');
}

// ---- Navigation ---------------------------------------------------------------

interface StoredNavEntry {
  state: ArlingtonSectionState;
  reason: string;
}

/** The navigation the scraper recorded on the latest status capture, if it recorded one. */
export function storedNavigation(snapshots: Row[]): Partial<Record<ArlingtonSectionKey, StoredNavEntry>> | null {
  const payload = snapshotsFor(snapshots, 'status')[0]?.payload;
  const nav = payload && typeof payload === 'object' ? (payload as Row).navigation : null;
  const sections = nav && typeof nav === 'object' ? (nav as Row).sections : null;
  if (!sections || typeof sections !== 'object') return null;
  const out: Partial<Record<ArlingtonSectionKey, StoredNavEntry>> = {};
  for (const key of ARLINGTON_SECTION_KEYS) {
    const entry = (sections as Row)[key];
    const state = entry && typeof entry === 'object' ? str((entry as Row).state) : '';
    if ((ARLINGTON_SECTION_STATES as readonly string[]).includes(state)) {
      out[key] = { state: state as ArlingtonSectionState, reason: str((entry as Row).reason) };
    }
  }
  return Object.keys(out).length ? out : null;
}

function defaultReason(key: ArlingtonSectionKey, state: ArlingtonSectionState, hasData: boolean): string {
  const label = LABELS[key];
  const kept = hasData ? ' Previously captured items are kept below.' : '';
  switch (state) {
    case 'available':
      return '';
    case 'empty':
      return {
        record_details: 'The portal listed no record details.',
        processing_status: 'The portal listed no processing-status stages.',
        related_records: 'The portal listed no related records.',
        attachments: 'The portal listed no attachments.',
        inspections: 'The portal listed no inspections.',
        payments: 'The portal listed no payments.',
        plan_review: 'The portal Plan Review lists no documents or comments.',
      }[key];
    case 'unavailable':
      return `The portal does not offer ${label} for this record.${hasData ? ' Previously captured items are kept below.' : ''}`;
    case 'inaccessible':
      return `${label} did not open on the portal during the last sync.${kept}`;
    default:
      return {
        record_details: 'No record details were captured.',
        processing_status: 'Processing status was not captured.',
        related_records: 'Related records were not confirmed on this capture.',
        attachments: 'Attachments were not captured.',
        inspections: 'No inspections were captured.',
        payments: 'The portal Payments tab is a live fee page. This capture does not include a fee ledger, so no amounts are shown.',
        plan_review: 'Plan Review was not captured.',
      }[key];
  }
}

function sectionState(detail: PermitDetail, name: string): Row | null {
  return detail.sections.find((row) => row.section === name) ?? null;
}

/** What the stored rows say about one section when the capture recorded no navigation. */
function derived(detail: PermitDetail, key: ArlingtonSectionKey): { state: ArlingtonSectionState; reason?: string } {
  const groups = infoGroups(detail.snapshots);
  switch (key) {
    case 'record_details': {
      const details = groups.filter((group) => !isRelated(group) && !isProjectInfo(group) && !isPayment(group));
      const fields = details.some((group) => Array.isArray(group.fields) && (group.fields as Row[]).length > 0);
      return { state: fields || str(detail.permit.address) ? 'available' : 'not_captured' };
    }
    case 'processing_status': {
      const stages = currentRows(detail.workflows).filter((row) => str(row.name) && str(row.name) !== 'Inspections');
      const tasks = currentRows(detail.tasks).filter((task) => str(task.workflow_portal_id) !== 'Inspections');
      if (stages.length || tasks.length) return { state: 'available' };
      const wf = sectionState(detail, 'workflows');
      return { state: wf?.status === 'ok' && Number(wf.item_count) === 0 ? 'empty' : 'not_captured' };
    }
    case 'related_records': {
      if (groups.filter(isRelated).flatMap(relatedRecordRows).length) return { state: 'available' };
      return { state: relatedConfirmedEmpty(groups) ? 'empty' : 'not_captured' };
    }
    case 'attachments': {
      const ids = eplanFolderIds(detail.folders);
      if (currentRows(detail.documents).some((doc) => !isEplanDoc(doc, ids))) return { state: 'available' };
      const folder = currentRows(detail.folders).find((row) => str(row.portal_folder_id) === 'accela:attachments');
      const files = sectionState(detail, 'files');
      const listedNone = folder && folder.files_count !== null && folder.files_count !== undefined && Number(folder.files_count) === 0;
      return { state: listedNone && files?.status === 'ok' ? 'empty' : 'not_captured' };
    }
    case 'inspections':
      return { state: inspectionRows(detail.tasks).length ? 'available' : 'not_captured' };
    case 'payments':
      return { state: groups.some(isPayment) ? 'available' : 'not_captured' };
    case 'plan_review': {
      const folders = currentRows(detail.folders);
      const root = folders.find((row) => str(row.portal_folder_id) === 'eplan');
      // The scraper writes an empty ePlan root only when Plan Review says "This record does not use plan review."
      if (root && root.files_count !== null && root.files_count !== undefined && Number(root.files_count) === 0) {
        return { state: 'unavailable', reason: 'The portal says this record does not use Plan Review.' };
      }
      const ids = eplanFolderIds(detail.folders);
      const docs = currentRows(detail.documents).filter((doc) => isEplanDoc(doc, ids));
      if (docs.some((doc) => /portal_section_unavailable/i.test(str(doc.download_error)))) return { state: 'inaccessible' };
      if (docs.length || currentRows(detail.comments).length) return { state: 'available' };
      // A bare ePlan root with no store under it is not evidence either way.
      const stores = folders.filter((row) => str(row.portal_folder_id).startsWith('eplan:'));
      if (!stores.length) return { state: 'not_captured' };
      const listedNone = stores.every((row) => row.files_count !== null && row.files_count !== undefined && Number(row.files_count) === 0);
      return { state: listedNone ? 'empty' : 'available' };
    }
  }
}

function storedData(detail: PermitDetail, key: ArlingtonSectionKey): boolean {
  const groups = infoGroups(detail.snapshots);
  const ids = eplanFolderIds(detail.folders);
  switch (key) {
    case 'record_details':
      return derived(detail, key).state === 'available';
    case 'processing_status':
      return derived(detail, key).state === 'available';
    case 'related_records':
      return groups.filter(isRelated).flatMap(relatedRecordRows).length > 0;
    case 'attachments':
      return detail.documents.some((doc) => !isEplanDoc(doc, ids));
    case 'inspections':
      return inspectionRows(detail.tasks).length > 0;
    case 'payments':
      return groups.some(isPayment);
    case 'plan_review':
      return detail.documents.some((doc) => isEplanDoc(doc, ids))
        || detail.comments.length > 0
        || groups.some((group) => isProjectInfo(group) && Array.isArray(group.fields) && (group.fields as Row[]).length > 0);
  }
}

/**
 * Record Info items and Payments are on every Accela record, so they stay listed unless the portal does not
 * offer them. Plan Review is per record: it is listed only on evidence that the portal offers it, or when
 * stored ePlan files, comments or project fields exist.
 */
function isShown(key: ArlingtonSectionKey, state: ArlingtonSectionState, hasData: boolean): boolean {
  if (hasData) return true;
  if (key === 'plan_review') return state === 'available' || state === 'empty' || state === 'inaccessible';
  return state !== 'unavailable';
}

export function arlingtonSections(detail: PermitDetail): ArlingtonSection[] {
  const stored = storedNavigation(detail.snapshots);
  return ARLINGTON_SECTION_KEYS.map((key) => {
    const fromCapture = stored?.[key];
    const fallback = fromCapture ? null : derived(detail, key);
    const state = fromCapture?.state ?? fallback!.state;
    const hasData = storedData(detail, key);
    const historical = hasData && (state === 'unavailable' || state === 'inaccessible');
    const custom = fromCapture?.reason || fallback?.reason || '';
    const reason = custom
      ? `${custom}${historical && !/kept/i.test(custom) ? ' Previously captured items are kept below.' : ''}`
      : defaultReason(key, state, hasData);
    return { key, label: LABELS[key], menu: MENU[key], state, shown: isShown(key, state, hasData), hasData, historical, reason };
  });
}
