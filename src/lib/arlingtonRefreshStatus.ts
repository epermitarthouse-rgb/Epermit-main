/**
 * The refresh outcome shown on an Arlington permit page. The worker lists the shared sections a refresh did not
 * read in full ("Info, Files, Tasks, Reviews, Workflows not fully read"). A section read in full earlier keeps
 * that read (apply_permit_sync_batch does not replace an ok section with a partial one), so it is not outstanding.
 * Outstanding items are the sections whose stored state is still incomplete, named as the Accela record names them.
 * Other portals keep the worker's wording.
 */

import type { PermitProgress } from '@/lib/permitSync';

type Row = Record<string, unknown>;

export const ARLINGTON_ADAPTER_KEY = 'arlington-accela';

const INCOMPLETE = new Set(['partial', 'failed', 'suspect_empty']);
const NOT_FULLY_READ = /^(.+) not fully read$/;
const EPLAN_WALL_SECTIONS = new Set(['files', 'reviews', 'workflows', 'info']);
const ARLINGTON_EPLAN_WALL = /eplan documents were not available|eplan was not opened from Plan Review|plan review unavailable|plan review missing|unable to complete server request/i;

/** Worker section labels (core/worker.js SECTION_LABELS) to section keys. */
const SECTION_OF_LABEL: Record<string, string> = {
  Status: 'status', Info: 'info', Files: 'files', Tasks: 'tasks', Workflows: 'workflows', Reviews: 'reviews', Reports: 'reports',
};

/** The Accela record sections each shared section is read from. Arlington has no report exports. */
const ARLINGTON_LABELS: Record<string, string[]> = {
  status: ['Record status'],
  info: ['Record Details', 'Related Records'],
  workflows: ['Processing Status'],
  tasks: ['Processing Status', 'Inspections'],
  files: ['Attachments', 'Plan Review files'],
  reviews: ['Plan Review comments'],
  reports: [],
};

function arlingtonNames(sections: string[]): string[] {
  return [...new Set(sections.flatMap((s) => ARLINGTON_LABELS[s] ?? []))];
}

/**
 * Plain-language reason when an Arlington section is partial solely because the portal has a permanent
 * ePlan wall ("Unable to complete server request" on legacy records, or no Plan Review tab). Transient
 * gateway timeouts (504) are not excused and remain outstanding.
 */
export function arlingtonSectionPortalLimit(section: string, row: Row | undefined): string | null {
  if (!row || !EPLAN_WALL_SECTIONS.has(section)) return null;
  if (String(row.status ?? '') !== 'partial') return null;
  const error = String(row.last_error ?? '');
  if (!ARLINGTON_EPLAN_WALL.test(error)) return null;
  if (/not opened from Plan Review|plan review missing/i.test(error)) {
    return 'Plan Review is not available for this record on the portal';
  }
  return 'Plan Review is unavailable for this legacy record on the portal';
}

export function arlingtonRefreshProgress(progress: PermitProgress | null | undefined, sectionStates: Row[]): PermitProgress | null {
  if (!progress) return null;
  if (progress.phase !== 'completed_with_warnings' || !progress.message) return progress;
  const parts = progress.message.split('; ');
  const unreadPart = parts.find((p) => NOT_FULLY_READ.test(p));
  if (!unreadPart) return progress;
  const unread = NOT_FULLY_READ.exec(unreadPart)![1].split(', ').map((label) => SECTION_OF_LABEL[label] ?? label.toLowerCase());
  const storedRow = new Map(sectionStates.map((row) => [String(row.section ?? ''), row]));
  const stored = new Map(sectionStates.map((row) => [String(row.section ?? ''), String(row.status ?? '')]));
  // A complete Arlington file read opens Plan Review's Review Results, so it also read the comments (or that there
  // were none). A later partial read overwrites a confirmed-empty comment state, but not the complete file read.
  const covered = (s: string) => !INCOMPLETE.has(stored.get(s) ?? 'failed') || (s === 'reviews' && stored.get('files') === 'ok');
  const portalReasons: string[] = [];
  const portalLimited = new Set<string>();
  for (const s of unread) {
    if (covered(s)) continue;
    const reason = arlingtonSectionPortalLimit(s, storedRow.get(s));
    if (reason) {
      portalLimited.add(s);
      if (!portalReasons.includes(reason)) portalReasons.push(reason);
    }
  }
  const outstanding = unread.filter((s) => !covered(s) && !portalLimited.has(s));
  const kept = arlingtonNames(unread.filter((s) => covered(s))).filter((name) => !arlingtonNames(outstanding).includes(name));
  const others = parts.filter((p) => p !== unreadPart);
  const lines = [...others];
  if (outstanding.length && arlingtonNames(outstanding).length) lines.push(`${arlingtonNames(outstanding).join(', ')} not fully read`);
  const open = lines.length > 0;
  if (kept.length) lines.push(`${kept.join(', ')} did not fully reopen on this refresh; the last complete read is kept`);
  const portalNote = portalReasons.length ? `Not available from the portal: ${portalReasons.join('; ')}` : null;
  if (open) {
    return {
      ...progress,
      phase: 'completed_with_warnings',
      message: lines.join('; ') || null,
      ...(portalNote ? { portal_note: portalNote } : {}),
    };
  }
  if (portalNote) {
    return {
      ...progress,
      phase: 'completed_with_portal_limits',
      message: [portalNote, ...lines].join('; '),
      portal_note: null,
    };
  }
  return { ...progress, phase: 'completed', message: lines.join('; ') || null };
}
