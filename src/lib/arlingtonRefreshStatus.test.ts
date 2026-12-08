import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PermitSyncPanel } from '@/components/permits/PermitSyncControls';
import { arlingtonRefreshProgress } from '@/lib/arlingtonRefreshStatus';
import type { PermitProgress } from '@/lib/permitSync';

(globalThis as { React?: typeof React }).React = React;

const progress = (over: Partial<PermitProgress> = {}): PermitProgress => ({
  permit_id: 'p1', job_id: 'j1', job_status: 'running', job_trigger: 'manual', phase: 'completed_with_warnings',
  files_total: 8, files_captured: 8, files_pending: 0, files_failed: 0, reports_total: null,
  reports_captured: null, reports_failed: null, error_code: null,
  message: 'Info, Files, Tasks, Reviews, Workflows not fully read', started_at: null, finished_at: null,
  updated_at: null, next_attempt_at: null, last_success_at: '2026-12-04T09:02:00Z', ...over,
});

const states = (map: Record<string, string>) => Object.entries(map).map(([section, status]) => ({ section, status }));

describe('Arlington refresh outcome', () => {
  it('is completed when every section this refresh did not reopen keeps a complete earlier read', () => {
    const out = arlingtonRefreshProgress(progress(), states({ status: 'ok', info: 'ok', files: 'ok', tasks: 'ok', workflows: 'ok', reviews: 'ok', reports: 'absent' }));
    assert.equal(out?.phase, 'completed');
    assert.equal(out?.message, 'Record Details, Related Records, Attachments, Plan Review files, Processing Status, Inspections, Plan Review comments did not fully reopen on this refresh; the last complete read is kept');
    const html = renderToStaticMarkup(createElement(PermitSyncPanel, { progress: out }));
    assert.match(html, /Portal refresh: Completed</);
    assert.doesNotMatch(html, /outstanding items|Info, Files|Workflows/);
  });

  it('lists only sections still incomplete in storage, by their Accela names', () => {
    const out = arlingtonRefreshProgress(progress(), states({ info: 'ok', files: 'ok', reviews: 'ok', tasks: 'partial', workflows: 'partial' }));
    assert.equal(out?.phase, 'completed_with_warnings');
    assert.equal(out?.message, 'Processing Status, Inspections not fully read; Record Details, Related Records, Attachments, Plan Review files, Plan Review comments did not fully reopen on this refresh; the last complete read is kept');
    const inspectionsOnly = arlingtonRefreshProgress(progress({ message: 'Tasks not fully read' }), states({ tasks: 'partial', workflows: 'ok' }));
    assert.equal(inspectionsOnly?.message, 'Processing Status, Inspections not fully read');
    const comments = arlingtonRefreshProgress(progress({ message: 'Reviews not fully read' }), states({ reviews: 'partial', files: 'ok' }));
    assert.equal(comments?.phase, 'completed', 'a complete file read included the Plan Review comments');
    const noFiles = arlingtonRefreshProgress(progress({ message: 'Files, Reviews not fully read' }), states({ reviews: 'partial', files: 'partial' }));
    assert.equal(noFiles?.message, 'Attachments, Plan Review files, Plan Review comments not fully read');
    const never = arlingtonRefreshProgress(progress({ message: 'Files not fully read' }), []);
    assert.equal(never?.phase, 'completed_with_warnings');
    assert.equal(never?.message, 'Attachments, Plan Review files not fully read');
  });

  it('keeps file and report items and messages without a section list', () => {
    const files = arlingtonRefreshProgress(progress({ message: '2 files left for the next refresh; Files not fully read' }), states({ files: 'ok' }));
    assert.equal(files?.phase, 'completed_with_warnings');
    assert.equal(files?.message, '2 files left for the next refresh; Attachments, Plan Review files did not fully reopen on this refresh; the last complete read is kept');
    const vague = progress({ message: 'some portal details could not be confirmed' });
    assert.equal(arlingtonRefreshProgress(vague, states({ info: 'ok' })), vague);
    const done = progress({ phase: 'completed', message: null });
    assert.equal(arlingtonRefreshProgress(done, []), done);
    assert.equal(arlingtonRefreshProgress(null, []), null);
  });

  it('classifies permanent Arlington ePlan portal walls as portal limitations instead of outstanding warnings', () => {
    const legacy = arlingtonRefreshProgress(
      progress({ message: 'Files, Reviews, Workflows not fully read' }),
      [
        { section: 'files', status: 'partial', last_error: 'eplan documents were not available' },
        { section: 'reviews', status: 'partial', last_error: 'plan review unavailable' },
        { section: 'workflows', status: 'partial', last_error: 'plan review unavailable' },
      ],
    );
    assert.equal(legacy?.phase, 'completed_with_portal_limits');
    assert.match(String(legacy?.message), /Not available from the portal: Plan Review is unavailable for this legacy record/);
    assert.equal(legacy?.portal_note, null);

    const noTab = arlingtonRefreshProgress(
      progress({ message: 'Files, Reviews, Workflows not fully read' }),
      [
        { section: 'files', status: 'partial', last_error: 'eplan was not opened from Plan Review' },
        { section: 'reviews', status: 'partial', last_error: 'plan review missing' },
        { section: 'workflows', status: 'partial', last_error: 'plan review missing' },
      ],
    );
    assert.equal(noTab?.phase, 'completed_with_portal_limits');
    assert.match(String(noTab?.message), /Plan Review is not available for this record on the portal/);

    const mixed = arlingtonRefreshProgress(
      progress({ message: 'Files, Tasks not fully read' }),
      [
        { section: 'files', status: 'partial', last_error: 'eplan documents were not available' },
        { section: 'tasks', status: 'partial', last_error: 'inspection pages were not all read' },
      ],
    );
    assert.equal(mixed?.phase, 'completed_with_warnings');
    assert.equal(mixed?.message, 'Processing Status, Inspections not fully read');
    assert.match(String(mixed?.portal_note), /Plan Review is unavailable for this legacy record/);

    const gateway = arlingtonRefreshProgress(
      progress({ message: 'Files not fully read' }),
      [{ section: 'files', status: 'partial', last_error: 'eplan_gateway_timeout' }],
    );
    assert.equal(gateway?.phase, 'completed_with_warnings', 'transient 504 gateway timeout stays outstanding');
  });

  it('leaves other portals on the worker wording', () => {
    const dc = progress({ message: 'Reviews, Status not fully read' });
    const html = renderToStaticMarkup(createElement(PermitSyncPanel, { progress: dc }));
    assert.match(html, /Portal refresh: Completed with outstanding items/);
    assert.match(html, /Reviews, Status not fully read/);
  });
});
