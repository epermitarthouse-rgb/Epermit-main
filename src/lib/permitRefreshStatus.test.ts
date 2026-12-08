import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { arlingtonRefreshProgress } from '@/lib/arlingtonRefreshStatus';
import { classifyDocument, classifyReport, permitRefreshProgress, portalLimitedSections, reportPortalLimit, type RefreshEvidence } from '@/lib/permitRefreshStatus';
import type { PermitProgress } from '@/lib/permitSync';

const progress = (over: Partial<PermitProgress> = {}): PermitProgress => ({
  permit_id: 'p1', job_id: 'j1', job_status: 'completed_with_warnings', job_trigger: 'manual', phase: 'completed_with_warnings',
  files_total: 10, files_captured: 6, files_pending: 0, files_failed: 4, reports_total: 5, reports_captured: 2, reports_failed: 3,
  error_code: null, message: null, started_at: null, finished_at: '2026-12-04T00:00:00Z', updated_at: null, next_attempt_at: null,
  last_success_at: '2026-12-04T00:00:00Z', ...over,
});

const section = (name: string, status: string, over: Record<string, unknown> = {}) => ({ section: name, status, last_error: null, item_count: null, ...over });
const doc = (over: Record<string, unknown> = {}) => ({ id: 'd', download_status: 'failed', download_permitted: true, capture_attempts: 1, download_error: null, ...over });
const report = (over: Record<string, unknown> = {}) => ({ report_key: '1', content_status: 'failed', content_error: null, ...over });
const evidence = (over: Partial<RefreshEvidence> = {}): RefreshEvidence => ({ sections: [], documents: [], reports: [], ...over });

describe('permit refresh status: DC', () => {
  it('reviews partial with comments captured and an SSRS configuration-error report are portal limitations, not outstanding', () => {
    const shown = permitRefreshProgress('dc-projectdox', progress({ message: '3 reports not captured yet; Reviews not fully read', reports_failed: 3 }), evidence({
      sections: [section('reviews', 'partial', { item_count: 12 })],
      reports: [report({ report_key: '12', content_error: 'report rendered without an exported file' }), report({ report_key: '14', content_error: 'report_needs_workflow: none' }), report({ report_key: '15', content_error: 'parameters_required:APNO' })],
      viewerErrorReportKeys: new Set(['12']),
    }));
    assert.equal(shown?.phase, 'completed_with_portal_limits');
    assert.doesNotMatch(String(shown?.message), /outstanding/i);
    assert.match(String(shown?.message), /Not available from the portal/);
    assert.match(String(shown?.message), /1 report that needs extra parameters on the portal/);
    assert.match(String(shown?.message), /1 report the portal lists without a workflow yet/);
    assert.match(String(shown?.message), /1 report the portal's report viewer cannot render/);
    assert.match(String(shown?.message), /Reviews: comments captured/);
    assert.equal(shown?.reports_failed, 0, 'portal-limited reports are not "failed"');
  });

  it('the oversize file above our capture cap stays outstanding, named alone', () => {
    const shown = permitRefreshProgress('dc-projectdox', progress({ message: '1 file is too large to capture', files_failed: 0, reports_failed: 0 }), evidence({
      documents: [doc({ download_status: 'deferred_oversize', download_permitted: false })],
    }));
    assert.equal(shown?.phase, 'completed_with_warnings');
    assert.equal(shown?.message, '1 file is too large to capture');
    assert.equal(shown?.portal_note, null);
  });

  it('a report that failed for another reason, with no confirmed server error, stays outstanding', () => {
    const shown = permitRefreshProgress('dc-projectdox', progress({ message: '1 report not captured yet' }), evidence({
      reports: [report({ content_error: 'report rendered without an exported file' })],
    }));
    assert.equal(shown?.phase, 'completed_with_warnings');
    assert.equal(shown?.message, '1 report not captured yet');
  });

  it('reviews partial with no comments and no confirmed server error stays outstanding', () => {
    const shown = permitRefreshProgress('dc-projectdox', progress({ message: 'Reviews not fully read' }), evidence({ sections: [section('reviews', 'partial', { item_count: 0 })] }));
    assert.equal(shown?.phase, 'completed_with_warnings');
    assert.equal(shown?.message, 'Reviews not fully read');
  });

  it('reviews partial with no comments is a portal limitation when its comments report shows the server error', () => {
    const shown = permitRefreshProgress('dc-projectdox', progress({ message: 'Reviews not fully read' }), evidence({
      sections: [section('reviews', 'partial', { item_count: 0 })],
      viewerErrorReportKeys: new Set(['12']),
    }));
    assert.equal(shown?.phase, 'completed_with_portal_limits');
  });
});

describe('permit refresh status: Montgomery', () => {
  it('a 404 from RetrieveFile on a view-only file is a portal limitation from the first failure; another failed file stays outstanding', () => {
    const e404 = 'portal API answered 404 (RetrieveFile)';
    const only = permitRefreshProgress('montgomery-projectdox', progress({ message: '1 file failed and will be retried' }), evidence({
      documents: [doc({ download_permitted: false, download_error: e404, capture_attempts: 1 })],
    }));
    assert.equal(only?.phase, 'completed_with_portal_limits');
    const mixed = permitRefreshProgress('montgomery-projectdox', progress({ message: '2 files failed and will be retried' }), evidence({
      documents: [doc({ download_permitted: false, download_error: e404 }), doc({ id: 'x', download_error: 'viewer postback refused' })],
    }));
    assert.equal(mixed?.phase, 'completed_with_warnings');
    assert.equal(mixed?.message, '1 file failed and will be retried');
    assert.match(String(mixed?.portal_note), /1 file the portal could not render or serve/);
  });

  it('the same 404 on a downloadable file is not excused', () => {
    assert.equal(classifyDocument('montgomery-projectdox', doc({ download_permitted: true, download_error: 'portal API answered 404 (RetrieveFile)' })), 'outstanding');
  });
});

describe('permit refresh status: PGC', () => {
  it('portal_document_not_rendered is a portal limitation from the first failure, not after five attempts', () => {
    const shown = permitRefreshProgress('pgc-eplan', progress({ message: '3 files failed and will be retried', files_failed: 3, reports_failed: 0 }), evidence({
      documents: [1, 2, 3].map((n) => doc({ id: `d${n}`, capture_attempts: 1, download_error: 'portal_document_not_rendered' })),
    }));
    assert.equal(shown?.phase, 'completed_with_portal_limits');
    assert.equal(shown?.files_failed, 0);
    assert.doesNotMatch(String(shown?.message), /outstanding/i);
  });

  it('files still queued or retryable are outstanding while rendered-failure files are not', () => {
    const shown = permitRefreshProgress('pgc-eplan', progress({ message: '2 files left for the next refresh; 1 file failed and will be retried', reports_failed: 0 }), evidence({
      documents: [
        doc({ id: 'a', download_status: 'not_requested', download_permitted: true, capture_attempts: 0 }),
        doc({ id: 'b', download_status: 'pending', download_permitted: true, capture_attempts: 0 }),
        doc({ id: 'c', download_error: 'viewer postback refused' }),
        doc({ id: 'd', download_error: 'portal_document_not_rendered' }),
      ],
    }));
    assert.equal(shown?.phase, 'completed_with_warnings');
    assert.equal(shown?.message, '2 files left for the next refresh; 1 file failed and will be retried');
    assert.match(String(shown?.portal_note), /1 file the portal could not render or serve/);
  });

  it('tasks with no rows for the applicant account and reviews with no review cycle yet are portal limitations', () => {
    const shown = permitRefreshProgress('pgc-eplan', progress({ message: 'Reviews, Tasks not fully read', files_failed: 0, reports_failed: 0 }), evidence({
      statusRaw: 'Applicant Upload',
      sections: [
        section('reviews', 'failed', { last_error: 'report page has no Review Comments table' }),
        section('tasks', 'failed', { last_error: 'tasks tab has no task rows' }),
      ],
    }));
    assert.equal(shown?.phase, 'completed_with_portal_limits');
    assert.match(String(shown?.message), /Reviews: no review cycle on the portal yet/);
    assert.match(String(shown?.message), /Tasks: the portal lists no tasks/);
  });

  it('reviews that failed for another reason, or on a permit already in review, stay outstanding', () => {
    const base = { sections: [section('reviews', 'failed', { last_error: 'timeout' })] };
    assert.equal(permitRefreshProgress('pgc-eplan', progress({ message: 'Reviews not fully read', files_failed: 0, reports_failed: 0 }), evidence({ ...base, statusRaw: 'Applicant Upload' }))?.phase, 'completed_with_warnings');
    const inReview = evidence({ statusRaw: 'In Review', reviewCycle: '1', sections: [section('reviews', 'failed', { last_error: 'report page has no Review Comments table' })] });
    assert.equal(permitRefreshProgress('pgc-eplan', progress({ message: 'Reviews not fully read', files_failed: 0, reports_failed: 0 }), inReview)?.phase, 'completed_with_warnings');
  });

  it('a section read in full earlier is kept, so it is not outstanding', () => {
    const shown = permitRefreshProgress('pgc-eplan', progress({ message: 'Info not fully read', files_failed: 0, reports_failed: 0 }), evidence({ sections: [section('info', 'ok')] }));
    assert.equal(shown?.phase, 'completed');
    assert.equal(shown?.message, null);
  });

  it('a worker message this module cannot recompute stays outstanding in the worker words', () => {
    const shown = permitRefreshProgress('pgc-eplan', progress({ message: 'some portal details could not be confirmed', files_failed: 0, reports_failed: 0 }), evidence());
    assert.equal(shown?.phase, 'completed_with_warnings');
    assert.equal(shown?.message, 'some portal details could not be confirmed');
  });
});

describe('permit refresh status: other phases and portals', () => {
  it('leaves completed, failed and running phases untouched', () => {
    for (const phase of ['completed', 'failed', 'capturing_reviews', 'retrying'] as const) {
      const p = progress({ phase, message: 'Reviews not fully read' });
      assert.equal(permitRefreshProgress('pgc-eplan', p, evidence()), p, phase);
    }
  });

  it('leaves a portal without rules, and a permit whose evidence has not loaded, untouched', () => {
    const p = progress({ message: '2 files left for the next refresh' });
    assert.equal(permitRefreshProgress('baltimore-x', p, evidence()), p);
    assert.equal(permitRefreshProgress('pgc-eplan', p, null), p);
    assert.equal(permitRefreshProgress('pgc-eplan', null, evidence()), null);
  });

  it('Arlington output is exactly the Arlington evaluator’s, and untouched until its sections are read', () => {
    const p = progress({ message: 'Info, Files, Tasks, Reviews, Workflows not fully read' });
    const sections = [section('info', 'ok'), section('files', 'ok'), section('tasks', 'ok'), section('reviews', 'partial'), section('workflows', 'ok')];
    assert.deepEqual(permitRefreshProgress('arlington-accela', p, evidence({ sections })), arlingtonRefreshProgress(p, sections));
    assert.equal(permitRefreshProgress('arlington-accela', p, null), p);
    assert.equal(permitRefreshProgress('arlington-accela', null, evidence({ sections })), null);
  });
});

describe('permit refresh status: item classes', () => {
  it('reports the portal cannot provide', () => {
    assert.equal(reportPortalLimit(report({ content_error: 'parameters_required:User Email' })), 'parameters');
    assert.equal(reportPortalLimit(report({ content_error: 'report_needs_workflow: no workflow' })), 'needs_workflow');
    assert.equal(reportPortalLimit(report({ content_error: 'report rendered without an exported file' })), null);
    assert.equal(reportPortalLimit(report({ content_error: 'report rendered without an exported file' }), new Set(['1'])), 'viewer_error');
    assert.equal(reportPortalLimit(report({ content_status: 'captured' })), null);
    assert.equal(classifyReport('dc-projectdox', report({ content_error: 'viewer postback refused' })), 'outstanding');
    assert.equal(classifyReport('dc-projectdox', report({ content_status: 'captured' })), 'stored');
  });

  it('only portals with rules excuse anything', () => {
    assert.equal(classifyDocument('arlington-accela', doc({ download_error: 'portal_document_not_rendered' })), 'outstanding');
    assert.equal(classifyReport('arlington-accela', report({ content_error: 'parameters_required' })), 'outstanding');
    assert.equal(classifyDocument('pgc-eplan', { download_status: 'stored', storage_path: 'a/b.pdf' }), 'stored');
  });

  it('lists the sections a portal limits', () => {
    const limited = portalLimitedSections('dc-projectdox', evidence({ sections: [section('reviews', 'partial', { item_count: 3 }), section('files', 'partial')] }));
    assert.deepEqual([...limited], ['reviews']);
    const arlingtonLimited = portalLimitedSections('arlington-accela', evidence({
      sections: [
        section('files', 'partial', { last_error: 'eplan documents were not available' }),
        section('reviews', 'partial', { last_error: 'plan review unavailable' }),
        section('tasks', 'partial', { last_error: 'inspection pages were not all read' }),
      ],
    }));
    assert.deepEqual([...arlingtonLimited].sort(), ['files', 'reviews']);
  });
});
