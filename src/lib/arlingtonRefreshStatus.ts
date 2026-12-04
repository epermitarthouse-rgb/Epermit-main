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

export function arlingtonRefreshProgress(progress: PermitProgress | null | undefined, sectionStates: Row[]): PermitProgress | null {
  if (!progress) return null;
  if (progress.phase !== 'completed_with_warnings' || !progress.message) return progress;
  const parts = progress.message.split('; ');
  const unreadPart = parts.find((p) => NOT_FULLY_READ.test(p));
  if (!unreadPart) return progress;
  const unread = NOT_FULLY_READ.exec(unreadPart)![1].split(', ').map((label) => SECTION_OF_LABEL[label] ?? label.toLowerCase());
  const stored = new Map(sectionStates.map((row) => [String(row.section ?? ''), String(row.status ?? '')]));
  // A complete Arlington file read opens Plan Review's Review Results, so it also read the comments (or that there
  // were none). A later partial read overwrites a confirmed-empty comment state, but not the complete file read.
  const covered = (s: string) => !INCOMPLETE.has(stored.get(s) ?? 'failed') || (s === 'reviews' && stored.get('files') === 'ok');
  const outstanding = unread.filter((s) => !covered(s));
  const kept = arlingtonNames(unread.filter((s) => !outstanding.includes(s))).filter((name) => !arlingtonNames(outstanding).includes(name));
  const others = parts.filter((p) => p !== unreadPart);
  const lines = [...others];
  if (outstanding.length && arlingtonNames(outstanding).length) lines.push(`${arlingtonNames(outstanding).join(', ')} not fully read`);
  const open = lines.length > 0;
  if (kept.length) lines.push(`${kept.join(', ')} did not fully reopen on this refresh; the last complete read is kept`);
  return { ...progress, phase: open ? 'completed_with_warnings' : 'completed', message: lines.join('; ') || null };
}
