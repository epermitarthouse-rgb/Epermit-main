import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  __centralPermitsTestHooks,
  assertPermitExportAllowed,
  currentRows,
  loadPermitExportBundles,
  grantPermitAccess,
  listAccessGrants,
  listPermitAccess,
  setPermitSourceVisibleToAll,
  setPermitUserHidden,
  linkProjectToPermit,
  listPermitProjectLinks,
  loadPermitDetail,
  loadProjectPermitLink,
  permitFreshness,
  unlinkProjectFromPermit,
  requestPermitSync,
  requestSourceRefresh,
  requestPermitRefresh,
  cancelSyncJob,
  retryPermitSyncJob,
  setPermitSyncSchedule,
  loadPermitProgress,
  loadRefreshEvidence,
  confirmViewerErrorReports,
  searchPermits,
  sectionTone,
  type CentralPermitsClient,
} from './centralPermits';

type Call = { kind: 'rpc' | 'from'; name: string; args?: unknown; ops: Array<[string, unknown[]]> };

function fakeClient(tables: Record<string, Record<string, unknown>[]>, rpcResult: (fn: string) => unknown = () => []) {
  const calls: Call[] = [];
  const client = {
    rpc(fn: string, args?: Record<string, unknown>) {
      calls.push({ kind: 'rpc', name: fn, args, ops: [] });
      const r = rpcResult(fn);
      return Promise.resolve(r instanceof Error ? { data: null, error: { message: r.message } } : { data: r, error: null });
    },
    from(table: string) {
      const call: Call = { kind: 'from', name: table, ops: [] };
      calls.push(call);
      let rows = [...(tables[table] ?? [])];
      const builder = {
        eq(col: string, v: unknown) { call.ops.push(['eq', [col, v]]); rows = rows.filter((r) => r[col] === v); return builder; },
        neq(col: string, v: unknown) { call.ops.push(['neq', [col, v]]); rows = rows.filter((r) => r[col] !== v); return builder; },
        in(col: string, vs: unknown[]) { call.ops.push(['in', [col, vs]]); rows = rows.filter((r) => vs.includes(r[col])); return builder; },
        range(from: number, to: number) { call.ops.push(['range', [from, to]]); rows = rows.slice(from, to + 1); return builder; },
        is(col: string, v: null) { call.ops.push(['is', [col, v]]); rows = rows.filter((r) => (r[col] ?? null) === v); return builder; },
        order(col: string, o?: unknown) { call.ops.push(['order', [col, o]]); return builder; },
        limit(n: number) { call.ops.push(['limit', [n]]); rows = rows.slice(0, n); return builder; },
        maybeSingle() { return Promise.resolve({ data: rows[0] ?? null, error: null }); },
        then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) {
          return Promise.resolve({ data: rows, error: null }).then(res, rej);
        },
      };
      return { select: (cols: string) => { call.ops.push(['select', [cols]]); return builder; } };
    },
  } as unknown as CentralPermitsClient;
  return { client, calls };
}

afterEach(() => __centralPermitsTestHooks.setClient(null));

describe('project ↔ permit links (R-1)', () => {
  const permits = [
    { id: 'p1', permit_number: 'D2500488', jurisdiction: 'DC', status_raw: 'Resubmit', last_synced_at: '2026-11-01T00:00:00Z' },
  ];

  it('loadProjectPermitLink returns null without a project id and never queries', async () => {
    const { client, calls } = fakeClient({});
    __centralPermitsTestHooks.setClient(client);
    assert.equal(await loadProjectPermitLink(''), null);
    assert.equal(calls.length, 0);
  });

  it('loadProjectPermitLink returns null when no link exists', async () => {
    const { client } = fakeClient({ project_permits: [], permits });
    __centralPermitsTestHooks.setClient(client);
    assert.equal(await loadProjectPermitLink('proj-1'), null);
  });

  it('loadProjectPermitLink joins the linked permit by id and maps the summary fields', async () => {
    const { client, calls } = fakeClient({
      project_permits: [{ project_id: 'proj-1', permit_id: 'p1' }],
      permits,
    });
    __centralPermitsTestHooks.setClient(client);
    const link = await loadProjectPermitLink('proj-1');
    assert.deepEqual(link, {
      permit_id: 'p1',
      permit_number: 'D2500488',
      jurisdiction: 'DC',
      status_raw: 'Resubmit',
      last_synced_at: '2026-11-01T00:00:00Z',
    });
    assert.deepEqual(calls[0].ops.find((o) => o[0] === 'eq'), ['eq', ['project_id', 'proj-1']]);
    assert.deepEqual(calls[1].ops.find((o) => o[0] === 'eq'), ['eq', ['id', 'p1']]);
  });

  it('listPermitProjectLinks embeds the project name and keeps hidden projects as null', async () => {
    const { client, calls } = fakeClient({
      project_permits: [
        { project_id: 'proj-1', permit_id: 'p1', created_at: '2026-11-02T00:00:00Z', projects: { id: 'proj-1', name: 'Hilltop Annex' } },
        { project_id: 'proj-2', permit_id: 'p1', created_at: '2026-11-03T00:00:00Z', projects: null },
      ],
    });
    __centralPermitsTestHooks.setClient(client);
    const rows = await listPermitProjectLinks('p1');
    assert.deepEqual(rows.map((r) => [r.project_id, r.project_name]), [['proj-1', 'Hilltop Annex'], ['proj-2', null]]);
    assert.equal(calls[0].ops.find((o) => o[0] === 'select')?.[1]?.[0], 'project_id, created_at, projects(id, name)');
    assert.deepEqual(calls[0].ops.find((o) => o[0] === 'eq'), ['eq', ['permit_id', 'p1']]);
  });

  it('linkProjectToPermit and unlinkProjectFromPermit call the audited admin RPCs with the same argument names', async () => {
    const { client, calls } = fakeClient({});
    __centralPermitsTestHooks.setClient(client);
    await linkProjectToPermit('proj-1', 'p1');
    await unlinkProjectFromPermit('proj-1', 'p1');
    assert.deepEqual(calls.map((c) => [c.kind, c.name, c.args]), [
      ['rpc', 'admin_link_project_permit', { p_project_id: 'proj-1', p_permit_id: 'p1' }],
      ['rpc', 'admin_unlink_project_permit', { p_project_id: 'proj-1', p_permit_id: 'p1' }],
    ]);
  });

  it('link and unlink refuse empty ids before any request', async () => {
    const { client, calls } = fakeClient({});
    __centralPermitsTestHooks.setClient(client);
    await assert.rejects(linkProjectToPermit('', 'p1'), /required/);
    await assert.rejects(unlinkProjectFromPermit('proj-1', ''), /required/);
    assert.equal(calls.length, 0);
  });

  it('link surfaces the RPC error (for example, a non-admin caller)', async () => {
    const { client } = fakeClient({}, () => new Error('platform admin required'));
    __centralPermitsTestHooks.setClient(client);
    await assert.rejects(linkProjectToPermit('proj-1', 'p1'), /admin_link_project_permit: platform admin required/);
  });
});

describe('central permits data layer', () => {
  it('searchPermits maps filters to the RLS-scoped RPC and reads the window total', async () => {
    const { client, calls } = fakeClient({}, () => [{ id: 'a', permit_number: 'D1', total_count: '42' }]);
    __centralPermitsTestHooks.setClient(client);
    const r = await searchPermits({ query: '  asbestos ', status: 'resubmit', offset: 25 });
    assert.equal(r.total, 42);
    assert.equal(r.rows.length, 1);
    assert.deepEqual(calls[0], {
      kind: 'rpc', name: 'search_permits', ops: [],
      args: { p_query: 'asbestos', p_status: 'resubmit', p_jurisdiction: null, p_include_removed: false, p_limit: 25, p_offset: 25 },
    });
    const empty = fakeClient({}, () => []);
    __centralPermitsTestHooks.setClient(empty.client);
    assert.deepEqual(await searchPermits({ query: '' }), { rows: [], total: 0 });
    assert.equal((empty.calls[0].args as Record<string, unknown>).p_query, null);
  });

  it('surfaces RPC errors instead of showing an empty list', async () => {
    __centralPermitsTestHooks.setClient(fakeClient({}, () => new Error('permission denied')).client);
    await assert.rejects(searchPermits({}), /search_permits: permission denied/);
  });

  it('loadPermitDetail returns null for unreadable permits and scopes every child query to the permit', async () => {
    const pid = 'p1';
    const { client, calls } = fakeClient({
      permits: [{ id: pid, permit_number: 'D2500488' }],
      permit_review_comments: [{ id: 'c1', permit_id: pid }, { id: 'c2', permit_id: 'other' }],
      permit_changes: [{ id: 'x', permit_id: pid }],
    });
    __centralPermitsTestHooks.setClient(client);
    const d = await loadPermitDetail(pid);
    assert.ok(d);
    assert.equal(d.permit.permit_number, 'D2500488');
    assert.deepEqual(d.comments.map((c) => c.id), ['c1']);
    assert.equal(d.changes.length, 1);
    const childCalls = calls.filter((c) => c.kind === 'from' && c.name !== 'permits');
    assert.equal(childCalls.length, 11);
    assert.ok(childCalls.some((c) => c.name === 'permit_snapshots'), 'detail loads raw snapshots for provenance');
    for (const c of childCalls) assert.deepEqual(c.ops.find(([op]) => op === 'eq'), ['eq', ['permit_id', pid]], c.name);

    __centralPermitsTestHooks.setClient(fakeClient({ permits: [] }).client);
    assert.equal(await loadPermitDetail('hidden'), null);
  });

  it('grantPermitAccess requires exactly one grantee and passes trimmed values', async () => {
    const { client, calls } = fakeClient({}, () => 'g1');
    __centralPermitsTestHooks.setClient(client);
    await assert.rejects(grantPermitAccess({ scope: 'permit', scopeRef: 'p', granteeUserId: 'u', granteeTenantId: 't' }), /exactly one grantee/);
    await assert.rejects(grantPermitAccess({ scope: 'permit', scopeRef: 'p' }), /exactly one grantee/);
    assert.equal(calls.length, 0);
    assert.equal(await grantPermitAccess({ scope: 'adapter', scopeRef: ' dc-projectdox ', granteeUserId: 'u1', note: ' ' }), 'g1');
    assert.deepEqual(calls[0].args, {
      p_scope_type: 'adapter', p_scope_ref: 'dc-projectdox', p_grantee_user_id: 'u1', p_grantee_tenant_id: null, p_note: null,
    });
  });

  it('hide / unhide, the source default and the access list call the audited RPCs; deny rows stay out of the grants list', async () => {
    const { client, calls } = fakeClient({
      permit_access_grants: [{ id: 'g1', effect: 'allow', revoked_at: null }, { id: 'g2', effect: 'deny', revoked_at: null }, { id: 'g3', revoked_at: null }],
    }, (fn) => (fn === 'admin_set_permit_user_hidden' ? true : fn === 'admin_list_permit_access' ? [{ user_id: 'u1', state: 'default' }] : null));
    __centralPermitsTestHooks.setClient(client);
    assert.deepEqual((await listAccessGrants()).map((g) => g.id), ['g1', 'g3'], 'hidden rows are not shown as grants; rows without effect (before the migration) are');
    assert.equal(await setPermitUserHidden({ userId: 'u1', credentialId: 'c1', hidden: true, note: ' ' }), true);
    await setPermitSourceVisibleToAll('c1', false);
    assert.deepEqual(await listPermitAccess('c1'), [{ user_id: 'u1', state: 'default' }]);
    assert.deepEqual(calls.filter((c) => c.kind === 'rpc').map((c) => [c.name, c.args]), [
      ['admin_set_permit_user_hidden', { p_user_id: 'u1', p_credential_id: 'c1', p_hidden: true, p_note: null }],
      ['admin_set_permit_source_default', { p_credential_id: 'c1', p_visible: false }],
      ['admin_list_permit_access', { p_credential_id: 'c1' }],
    ]);
    const failing = fakeClient({}, () => new Error('Not authorized'));
    __centralPermitsTestHooks.setClient(failing.client);
    await assert.rejects(setPermitUserHidden({ userId: 'u1', credentialId: 'c1', hidden: false }), /Not authorized/);
  });

  it('admin actions call the audited RPCs', async () => {
    const { client, calls } = fakeClient({}, () => 'job-1');
    __centralPermitsTestHooks.setClient(client);
    assert.equal(await requestPermitSync('cred-1'), 'job-1');
    assert.deepEqual(calls[0], { kind: 'rpc', name: 'admin_request_permit_sync', args: { p_credential_id: 'cred-1' }, ops: [] });
  });

  it('refresh requests, cancel, retry and schedule call the guarded RPCs with exact arguments', async () => {
    const { client, calls } = fakeClient({}, () => ({ job_id: 'j1', result: 'created', status: 'queued' }));
    __centralPermitsTestHooks.setClient(client);
    assert.deepEqual(await requestSourceRefresh('cred-1'), { job_id: 'j1', result: 'created', status: 'queued' });
    await requestPermitRefresh('p-1');
    await cancelSyncJob('j1');
    await retryPermitSyncJob('j1');
    await setPermitSyncSchedule({
      credentialId: 'cred-1', enabled: false, schedule: { frequency: 'daily', time: '02:00', timezone: 'America/New_York' },
      deepDefaults: null, maxAttempts: null,
    });
    assert.deepEqual(calls.map((c) => [c.name, c.args]), [
      ['request_permit_sync_refresh', { p_credential_id: 'cred-1' }],
      ['request_permit_refresh', { p_permit_id: 'p-1' }],
      ['cancel_permit_sync_job', { p_job_id: 'j1' }],
      ['admin_retry_permit_sync_job', { p_job_id: 'j1' }],
      ['admin_set_permit_sync_schedule', {
        p_credential_id: 'cred-1', p_enabled: false, p_schedule: { frequency: 'daily', time: '02:00', timezone: 'America/New_York' },
        p_deep_defaults: null, p_max_attempts: null,
      }],
    ]);
  });

  it('permit progress is read in chunks of 500 and keyed by permit', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `p${i}`);
    const { client, calls } = fakeClient({}, () => [{ permit_id: 'p3', phase: 'queued' }]);
    __centralPermitsTestHooks.setClient(client);
    const map = await loadPermitProgress(ids);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => ((c.args as { p_permit_ids: string[] }).p_permit_ids).length), [500, 500, 200]);
    assert.equal(map.get('p3')?.phase, 'queued');
  });

  it('child reads page past the 1000-row response cap instead of truncating', async () => {
    const pid = 'p1';
    const documents = Array.from({ length: 2345 }, (_, i) => ({ id: `d${String(i).padStart(5, '0')}`, permit_id: pid }));
    const { client, calls } = fakeClient({ permits: [{ id: pid }], permit_documents: documents });
    __centralPermitsTestHooks.setClient(client);
    const d = await loadPermitDetail(pid);
    assert.equal(d?.documents.length, 2345);
    const ranges = calls.filter((c) => c.name === 'permit_documents').map((c) => c.ops.find(([op]) => op === 'range')?.[1]);
    assert.deepEqual(ranges, [[0, 999], [1000, 1999], [2000, 2999]]);
  });

  it('loadPermitExportBundles groups every table per permit, drops unreadable ids and attaches the writing jobs', async () => {
    const { client, calls } = fakeClient({
      permits: [{ id: 'p1', permit_number: 'A1' }, { id: 'p2', permit_number: 'A2' }],
      permit_section_state: [{ permit_id: 'p1', section: 'status' }, { permit_id: 'p2', section: 'status' }],
      permit_snapshots: [{ id: 's1', permit_id: 'p1', run_id: 'job-1' }, { id: 's2', permit_id: 'p2', run_id: 'job-2' }],
      permit_documents: [{ id: 'd1', permit_id: 'p1' }, { id: 'd2', permit_id: 'p1' }],
      permit_sync_jobs: [{ id: 'job-1' }, { id: 'job-2' }],
    });
    __centralPermitsTestHooks.setClient(client);
    const bundles = await loadPermitExportBundles(['p2', 'p1', 'hidden', 'p1']);
    assert.deepEqual(bundles.map((b) => b.permit.id), ['p2', 'p1']);
    const p1 = bundles[1];
    assert.equal(p1.documents.length, 2);
    assert.deepEqual(p1.jobs.map((j) => j.id), ['job-1']);
    assert.deepEqual(bundles[0].jobs.map((j) => j.id), ['job-2']);
    assert.equal(calls.filter((c) => c.kind === 'rpc').length, 0, 'bundles are plain RLS reads, no RPC');
    for (const c of calls.filter((x) => x.name.startsWith('permit_') && x.name !== 'permit_sync_jobs')) {
      assert.equal(c.ops.find(([op]) => op === 'in')?.[1]?.[0], 'permit_id', c.name);
    }
  });

  it('assertPermitExportAllowed uses the existing admin guard RPC and refuses non-admins', async () => {
    const admin = fakeClient({}, () => null);
    __centralPermitsTestHooks.setClient(admin.client);
    await assertPermitExportAllowed();
    assert.deepEqual(admin.calls.map((c) => c.name), ['_admin_require_platform_admin']);
    __centralPermitsTestHooks.setClient(fakeClient({}, () => new Error('Not authorized')).client);
    await assert.rejects(assertPermitExportAllowed(), /limited to platform admins/);
  });

  it('freshness, section tone and current-row helpers', () => {
    const now = new Date('2026-11-06T12:00:00Z');
    assert.equal(permitFreshness(null, now), 'never');
    assert.equal(permitFreshness('garbage', now), 'never');
    assert.equal(permitFreshness('2026-11-06T00:00:00Z', now), 'fresh');
    assert.equal(permitFreshness('2026-11-04T23:00:00Z', now), 'stale');
    assert.equal(sectionTone('ok'), 'good');
    assert.equal(sectionTone('suspect_empty'), 'warn');
    assert.equal(sectionTone('failed'), 'bad');
    assert.equal(sectionTone('absent'), 'default');
    assert.deepEqual(currentRows([{ id: 1 }, { id: 2, removed_at: '2026-01-01' }]).map((r) => r.id), [1]);
  });
});

describe('refresh evidence for the queue (page-scoped, existing RLS reads only)', () => {
  const tables = {
    permits: [
      { id: 'dc1', adapter_key: 'dc-projectdox', status_raw: 'In Review', review_cycle: '1' },
      { id: 'arl1', adapter_key: 'arlington-accela', status_raw: 'Issued', review_cycle: null },
    ],
    permit_section_state: [
      { permit_id: 'dc1', section: 'reviews', status: 'partial', last_error: null, item_count: 4 },
      { permit_id: 'arl1', section: 'files', status: 'ok', last_error: null, item_count: 2 },
    ],
    permit_documents: [
      { id: 'a', permit_id: 'dc1', download_status: 'stored', removed_at: null },
      { id: 'b', permit_id: 'dc1', download_status: 'failed', removed_at: null, download_error: 'x' },
      { id: 'c', permit_id: 'arl1', download_status: 'pending', removed_at: null },
    ],
    permit_reports: [
      { id: 'r1', permit_id: 'dc1', report_key: '12', content_status: 'failed', content_error: 'report rendered without an exported file', removed_at: null },
      { id: 'r2', permit_id: 'dc1', report_key: '4', content_status: 'captured', content_error: null, removed_at: null },
    ],
    permit_report_contents: [
      { id: 'c1', permit_id: 'dc1', report_key: '12', text_content: 'Report Viewer Configuration Error: HTTP Handler has not been registered' },
      { id: 'c2', permit_id: 'dc1', report_key: '4', text_content: 'a normal report' },
    ],
  };

  it('reads sections for every permit, files and reports only for the ProjectDox ones, and skips stored files', async () => {
    const { client, calls } = fakeClient(tables);
    __centralPermitsTestHooks.setClient(client);
    const out = await loadRefreshEvidence(['dc1', 'arl1', 'dc1']);
    assert.deepEqual([...out.keys()].sort(), ['arl1', 'dc1']);
    const dc = out.get('dc1')!;
    assert.equal(dc.adapter_key, 'dc-projectdox');
    assert.equal(dc.sections.length, 1);
    assert.deepEqual(dc.documents?.map((d) => d.id), ['b'], 'the stored file is not fetched');
    assert.deepEqual(dc.reports?.map((r) => r.report_key), ['12'], 'only reports not captured are kept');
    assert.deepEqual([...(dc.viewerErrorReportKeys ?? [])], ['12'], 'confirmed from the stored report text');
    const arl = out.get('arl1')!;
    assert.deepEqual(arl.documents, [], 'Arlington files are not read');
    assert.ok(!calls.some((c) => c.name === 'permit_documents' && c.ops.some((o) => o[0] === 'in' && (o[1][1] as string[]).includes('arl1'))));
    assert.ok(calls.filter((c) => c.kind === 'from').every((c) => ['permits', 'permit_section_state', 'permit_documents', 'permit_reports', 'permit_report_contents'].includes(c.name)));
  });

  it('a failed report is not called a server error unless its stored text says so, and a read error confirms nothing', async () => {
    const { client } = fakeClient(tables);
    __centralPermitsTestHooks.setClient(client);
    const got = await confirmViewerErrorReports([{ permit_id: 'dc1', report_key: '12' }, { permit_id: 'dc1', report_key: '4' }]);
    assert.deepEqual([...(got.get('dc1') ?? [])], ['12']);
    assert.equal((await confirmViewerErrorReports([])).size, 0);
    const broken = { from() { throw new Error('boom'); }, rpc() { return Promise.resolve({ data: null, error: null }); } } as unknown as CentralPermitsClient;
    __centralPermitsTestHooks.setClient(broken);
    assert.equal((await confirmViewerErrorReports([{ permit_id: 'dc1', report_key: '12' }])).size, 0);
  });
});
