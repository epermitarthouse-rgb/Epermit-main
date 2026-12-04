import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PermitSyncCell, PermitSyncPanel, RefreshAllButton, RefreshPermitButton, SYNC_QUERY_KEY, SyncBatchBanner, warningSplitKeys } from "./PermitSyncControls";
import type { PermitRefreshEvidence } from "@/lib/centralPermits";
import { WorkerHealthPanel, workerHealth, workerLimitsLabel } from "@/components/admin/PermitSyncOperations";
import type { PermitProgress, SyncJobSummary, SyncSourceOverview } from "@/lib/permitSync";

(globalThis as { React?: typeof React }).React = React;

const render = (el: ReactElement) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, el)));

const job = (over: Partial<SyncJobSummary> = {}): SyncJobSummary => ({
  id: "j1", status: "running", phase: "processing", trigger: "manual", attempt_count: 1, max_attempts: 5,
  created_at: "2026-11-13T10:00:00Z", started_at: null, completed_at: null, next_attempt_at: null, error_code: null,
  scope: "all", current_portal_record_id: "R1", current_permit_number: "B2500001",
  permits_total: 72, permits_done: 12, permits_with_warnings: 1, permits_failed: 0,
  files_captured: 40, files_total: 90, reports_captured: 0, reports_total: 0, ...over,
});

const source = (over: Partial<SyncSourceOverview> = {}): SyncSourceOverview => ({
  credential_id: "c1", adapter_key: "dc-projectdox", jurisdiction: "Washington DC", status: "active",
  automation_enabled: false, can_refresh: true, permit_count: 72, schedule: null, next_run_at: null,
  last_scheduled_at: null, last_success_at: null, active_job: null, queued_job: null, last_job: null, ...over,
});

const progress = (over: Partial<PermitProgress> = {}): PermitProgress => ({
  permit_id: "p1", job_id: "j1", job_status: "running", job_trigger: "manual", phase: "capturing_reviews",
  files_total: null, files_captured: null, files_pending: null, files_failed: null, reports_total: null,
  reports_captured: null, reports_failed: null, error_code: null, message: null, started_at: null, finished_at: null,
  updated_at: null, next_attempt_at: null, last_success_at: null, ...over,
});

describe("Permit Queue refresh controls", () => {
  it("Refresh all is offered for sources the caller can refresh, including a first run with no permits", () => {
    const one = render(createElement(RefreshAllButton, { sources: [source()] }));
    assert.match(one, /Refresh all/);
    assert.match(one, /data-refresh-credential="c1"/);
    assert.equal(render(createElement(RefreshAllButton, { sources: [source({ can_refresh: false })] })), "");
    const first = render(createElement(RefreshAllButton, { sources: [source({ permit_count: 0, jurisdiction: "Prince George's County ePlan", adapter_key: "pgc-eplan" })] }));
    assert.match(first, /Run portal sync/);
    assert.match(first, /data-refresh-credential="c1"/);
    assert.match(render(createElement(RefreshAllButton, { sources: [source({ status: "inactive" })] })), /Refresh all/, "no schedule is not a block");
    for (const status of ["paused", "auth_failed", "waiting_user", "needs_encryption"]) {
      assert.equal(render(createElement(RefreshAllButton, { sources: [source({ status })] })), "", status);
    }
  });

  it("one Refresh all follows the jurisdiction filter and does not refresh every source", () => {
    const montgomery = source({
      credential_id: "test-credential-montgomery",
      adapter_key: "montgomery-projectdox",
      jurisdiction: "Montgomery County MD - Avolve",
    });
    const dc = source({
      credential_id: "dc-cred",
      adapter_key: "dc-projectdox",
      jurisdiction: "Washington DC - ProjectDox",
    });
    const both = [montgomery, dc];
    const all = render(createElement(RefreshAllButton, { sources: both, sourceKey: "all" }));
    assert.equal(all.match(/Refresh all/g)?.length, 1);
    assert.match(all, /disabled=""/);
    assert.match(all, /Select a jurisdiction/);
    assert.doesNotMatch(all, /data-refresh-credential/);
    assert.doesNotMatch(all, /·/);
    const montgomeryHtml = render(createElement(RefreshAllButton, { sources: both, sourceKey: "montgomery-projectdox::Montgomery County MD" }));
    assert.equal(montgomeryHtml.match(/Refresh all/g)?.length, 1);
    assert.doesNotMatch(montgomeryHtml, /disabled=""/);
    assert.match(montgomeryHtml, /data-refresh-credential="test-credential-montgomery"/);
    assert.doesNotMatch(montgomeryHtml, /dc-cred/);
    const dcHtml = render(createElement(RefreshAllButton, { sources: both, sourceKey: "dc-projectdox::Washington DC" }));
    assert.equal(dcHtml.match(/Refresh all/g)?.length, 1);
    assert.match(dcHtml, /data-refresh-credential="dc-cred"/);
    assert.doesNotMatch(dcHtml, /test-credential-montgomery/);
    assert.equal(render(createElement(RefreshAllButton, { sources: both, sourceKey: "dc-projectdox::Nowhere" })), "");
    const unlabeled = render(createElement(RefreshAllButton, { sources: both }));
    assert.equal(unlabeled.match(/Refresh all/g)?.length, 1);
    assert.match(unlabeled, /disabled=""/);
    assert.doesNotMatch(unlabeled, /·/);
  });

  it("the batch banner shows recorded counts, the current permit and Cancel for managers only", () => {
    const html = render(createElement(SyncBatchBanner, { sources: [source({ active_job: job() })] }));
    assert.match(html, /Washington DC/);
    assert.match(html, /Refreshing permits/);
    // DC sorts its warnings from stored rows, so the count waits for that check instead of showing the worker's.
    assert.match(html, /12 of 72 permits · 40 of 90 files/);
    assert.doesNotMatch(html, /outstanding items/);
    assert.match(html, /Now: B2500001/);
    assert.match(html, /Cancel refresh/);
    assert.doesNotMatch(html, /%/);
    const viewer = render(createElement(SyncBatchBanner, { sources: [source({ can_refresh: false, active_job: job() })] }));
    assert.doesNotMatch(viewer, /Cancel refresh/);
    assert.equal(render(createElement(SyncBatchBanner, { sources: [source()] })), "");
  });

  it("a portal without sorting rules keeps the worker's count of permits with outstanding items", () => {
    const html = render(createElement(SyncBatchBanner, { sources: [source({ adapter_key: "other-portal", active_job: job() })] }));
    assert.match(html, /12 of 72 permits · 1 with outstanding items · 40 of 90 files/);
  });

  it("the batch banner counts only permits with work left on our side as outstanding, and names the portal-limited ones apart", () => {
    const j = job({ permits_with_warnings: 3 });
    const row = (permit_id: string) => ({
      portal_record_id: permit_id, permit_id, permit_number: permit_id, phase: "completed_with_warnings" as const,
      files_total: 2, files_captured: 1, files_pending: 0, files_failed: 1, reports_total: 0, reports_captured: 0, reports_failed: 0,
      error_code: null, message: "1 file failed and will be retried", started_at: null, finished_at: "2026-11-13T10:05:00Z", updated_at: null,
    });
    const evidence = (error: string | null, status = "failed"): PermitRefreshEvidence => ({
      adapter_key: "pgc-eplan", sections: [], reports: [],
      documents: [{ id: "d", download_status: status, download_permitted: true, capture_attempts: 1, download_error: error }],
    });
    const client = new QueryClient();
    client.setQueryData(warningSplitKeys(j), { ...j, permits: [row("a"), row("b"), row("c")] });
    client.setQueryData([...SYNC_QUERY_KEY, "job-evidence", j.id, ["a", "b", "c"]], new Map([
      ["a", evidence("portal_document_not_rendered")],
      ["b", evidence("portal_document_not_rendered")],
      ["c", evidence("viewer postback refused")],
    ]));
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null,
      createElement(SyncBatchBanner, { sources: [source({ adapter_key: "pgc-eplan", jurisdiction: "Prince George's County ePlan", active_job: j })] }))));
    assert.match(html, /12 of 72 permits · 1 with outstanding items · 2 with portal limitations · 40 of 90 files/);
  });

  it("the batch banner explains a back-off wait", () => {
    const html = render(createElement(SyncBatchBanner, {
      sources: [source({ active_job: job({ status: "retry_wait", phase: "processing", attempt_count: 2, next_attempt_at: "2026-11-13T11:00:00Z" }) })],
    }));
    assert.match(html, /Waiting to retry/);
    assert.match(html, /attempt 2 of 5 used/);
  });

  it("row cell and button reflect the persisted phase", () => {
    assert.match(render(createElement(PermitSyncCell, { progress: null })), /Not refreshed yet/);
    const cell = render(createElement(PermitSyncCell, { progress: progress({ phase: "completed", job_status: "completed", files_total: 3, files_captured: 3, last_success_at: "2026-11-13T10:00:00Z" }) }));
    assert.match(cell, /Completed/);
    assert.match(cell, /3 of 3 files/);
    assert.match(cell, /Last refreshed/);
    assert.doesNotMatch(render(createElement(PermitSyncCell, { progress: progress({ phase: "completed", job_status: "completed", message: "no portal changes; nothing new to capture" }) })), /nothing new/);
    const warned = render(createElement(PermitSyncCell, { progress: progress({ phase: "completed_with_warnings", job_status: "completed_with_warnings", message: "2 files left for the next refresh; 1 report not captured yet" }) }));
    assert.match(warned, /2 files left for the next refresh; 1 report not captured yet/);
    const busy = render(createElement(RefreshPermitButton, { permitId: "p1", progress: progress() }));
    assert.match(busy, /Capturing reviews/);
    assert.match(busy, /disabled/);
    const idle = render(createElement(RefreshPermitButton, { permitId: "p1", progress: progress({ phase: "completed", job_status: "completed" }) }));
    assert.match(idle, />Refresh</);
    assert.doesNotMatch(idle, /disabled=""/);
  });

  it("detail panel shows outstanding items and the last successful refresh", () => {
    const html = render(createElement(PermitSyncPanel, {
      progress: progress({ phase: "completed_with_warnings", job_status: "completed_with_warnings", files_total: 10, files_captured: 7, files_pending: 3, message: "3 files left for the next refresh" }),
    }));
    assert.match(html, /Portal refresh: Completed with outstanding items/);
    assert.match(html, /7 of 10 files · 3 pending/);
    assert.match(html, /Last successful refresh: never/);
    assert.match(html, /3 files left for the next refresh/);
  });

  it("portal limitations read as information, never as outstanding items", () => {
    const limited = progress({
      phase: "completed_with_portal_limits", job_status: "completed_with_warnings", files_total: 10, files_captured: 7, files_pending: 0, files_failed: 0,
      message: "Not available from the portal: 3 files the portal could not render or serve",
    });
    const panel = render(createElement(PermitSyncPanel, { progress: limited }));
    assert.match(panel, /Portal refresh: Completed with portal limitations/);
    assert.match(panel, /Not available from the portal: 3 files the portal could not render or serve/);
    assert.doesNotMatch(panel, /outstanding/i);
    const cell = render(createElement(PermitSyncCell, { progress: limited }));
    assert.match(cell, /Completed with portal limitations/);
    assert.doesNotMatch(cell, /outstanding/i);
    assert.doesNotMatch(cell, /failed/);
  });

  it("outstanding items can carry a separate portal note", () => {
    const html = render(createElement(PermitSyncPanel, {
      progress: progress({ phase: "completed_with_warnings", message: "1 file is too large to capture", portal_note: "Not available from the portal: 2 files the portal could not render or serve" }),
    }));
    assert.match(html, /Completed with outstanding items/);
    assert.match(html, /1 file is too large to capture/);
    assert.match(html, /data-portal-note/);
  });
});

describe("worker health", () => {
  const now = Date.parse("2026-11-13T12:00:00Z");
  const w = (status: string, ageS: number) => ({
    worker_id: "w1", mode: "deep", status, current_job_id: null, started_at: "2026-11-13T09:00:00Z",
    last_seen_at: new Date(now - ageS * 1000).toISOString(), details: {},
  });
  it("is judged from the heartbeat age", () => {
    assert.equal(workerHealth(w("idle", 20), now).label, "Idle");
    assert.equal(workerHealth(w("busy", 20), now).label, "Working");
    assert.equal(workerHealth(w("busy", 180), now).tone, "warn");
    assert.equal(workerHealth(w("busy", 600), now).label, "Offline");
    assert.equal(workerHealth(w("stopped", 600), now).label, "Stopped");
  });
});

describe("worker panel", () => {
  const worker = (details: Record<string, unknown>) => ({
    worker_id: "w1", mode: "deep", status: "idle", current_job_id: null, started_at: "2026-11-13T09:00:00Z",
    last_seen_at: new Date().toISOString(), details,
  });
  it("shows scope and per-run limits, and warns when the worker is narrowed to specific permits", () => {
    const all = render(createElement(WorkerHealthPanel, { loading: false, status: { cron_available: true, cron_jobs: [], open_alerts: 0, workers: [worker({ scope: "all", limits: { max_files: 5000, max_bytes: 20 * 1024 * 1024 * 1024 }, version: "abc123" })] } }));
    assert.match(all, /All permits/);
    assert.match(all, /5000 files · 20480 MiB per run/);
    assert.doesNotMatch(all, /limited to specific permits/);
    const narrow = render(createElement(WorkerHealthPanel, { loading: false, status: { cron_available: true, cron_jobs: [], open_alerts: 0, workers: [worker({ scope: 2 })] } }));
    assert.match(narrow, /limited to specific permits/);
    assert.match(narrow, /2 permit\(s\) only/);
    assert.equal(workerLimitsLabel(null), "—");
  });
});
