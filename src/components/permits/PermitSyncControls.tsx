import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RefreshCw } from "lucide-react";
import { AlertBanner, StatusPill } from "@/components/design/ProductPrimitives";
import { formatTimestamp } from "@/components/permits/PermitRepositoryViews";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cancelSyncJob, loadPermitProgress, loadRefreshEvidence, loadSyncJobProgress, loadSyncOverview, requestPermitRefresh, requestSourceRefresh } from "@/lib/centralPermits";
import { ARLINGTON_ADAPTER_KEY } from "@/lib/arlingtonRefreshStatus";
import { permitRefreshProgress, usesPortalLimitRules } from "@/lib/permitRefreshStatus";
import {
  batchLine,
  isPermitBusy,
  jobStateLabel,
  jobTone,
  MESSAGE_PERMIT_PHASES,
  permitCountsLine,
  phaseLabel,
  phaseTone,
  refreshAllConfirmation,
  refreshResultMessage,
  refreshSourceForQueueFilter,
  sourceAllowsManualRefresh,
  sourceOpenJob,
  type PermitProgress,
  type RefreshResult,
  type SyncJobSummary,
  type SyncSourceOverview,
  type WarningSplit,
} from "@/lib/permitSync";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const SYNC_QUERY_KEY = ["central-permits", "sync"] as const;

/** Sources with refresh state. Polls every 10 s while a refresh is open, every 60 s otherwise. */
export function useSyncOverview(enabled = true) {
  return useQuery({
    queryKey: [...SYNC_QUERY_KEY, "overview"],
    queryFn: loadSyncOverview,
    enabled,
    refetchInterval: (q) => ((q.state.data ?? []).some((s) => sourceOpenJob(s)) ? 10000 : 60000),
  });
}

/** Latest refresh state for the given permits; polls every 10 s while any of them is queued or running. */
export function usePermitProgress(permitIds: string[], enabled = true) {
  const ids = [...permitIds].sort();
  return useQuery({
    queryKey: [...SYNC_QUERY_KEY, "permits", ids],
    queryFn: () => loadPermitProgress(ids),
    enabled: enabled && ids.length > 0,
    refetchInterval: (q) => ([...(q.state.data?.values() ?? [])].some(isPermitBusy) ? 10000 : 60000),
  });
}

/** Portals whose finished-with-warnings message is re-sorted from stored rows (see permitRefreshStatus.ts). */
const hasOutstandingRules = (adapterKey: string) => adapterKey === ARLINGTON_ADAPTER_KEY || usesPortalLimitRules(adapterKey);

/**
 * The progress to show for each row of the queue. A permit the worker finished "with warnings" is re-sorted by its
 * portal's rules from the stored sections, files and reports of just the permits on screen: work our side still owes
 * stays "outstanding", what the portal does not provide becomes a portal limitation.
 */
export function useEvaluatedProgress(
  rows: Array<{ id: string; adapter_key: string }>,
  progress: Map<string, PermitProgress> | undefined,
  enabled = true,
): (row: { id: string; adapter_key: string }) => PermitProgress | null {
  const needing = rows.filter((r) => progress?.get(r.id)?.phase === "completed_with_warnings" && hasOutstandingRules(r.adapter_key));
  const stamps = needing.map((r) => `${r.id}@${progress?.get(r.id)?.finished_at ?? ""}`).sort();
  const evidence = useQuery({
    queryKey: [...SYNC_QUERY_KEY, "evidence", stamps],
    queryFn: () => loadRefreshEvidence(needing.map((r) => r.id)),
    enabled: enabled && needing.length > 0,
    staleTime: 30000,
  });
  return (row) => permitRefreshProgress(row.adapter_key, progress?.get(row.id), evidence.data?.get(row.id));
}

/**
 * Counts for a running job's permits finished with warnings, sorted by the portal's rules. undefined: not applicable
 * (or the check failed), so the worker's count is shown; 'pending': still being worked out.
 */
export function warningSplitKeys(job: Pick<SyncJobSummary, "id" | "permits_with_warnings">) {
  return [...SYNC_QUERY_KEY, "job-progress", job.id, job.permits_with_warnings] as const;
}

export function useWarningSplit(job: SyncJobSummary, adapterKey: string): WarningSplit | "pending" | undefined {
  const applies = job.permits_with_warnings > 0 && hasOutstandingRules(adapterKey);
  const jobProgress = useQuery({
    queryKey: warningSplitKeys(job),
    queryFn: () => loadSyncJobProgress(job.id),
    enabled: applies,
    staleTime: 15000,
  });
  const warned = (jobProgress.data?.permits ?? []).filter((p) => p.phase === "completed_with_warnings" && !!p.permit_id);
  const ids = warned.map((p) => p.permit_id as string).sort();
  const evidence = useQuery({
    queryKey: [...SYNC_QUERY_KEY, "job-evidence", job.id, ids],
    queryFn: () => loadRefreshEvidence(ids),
    enabled: applies && ids.length > 0,
    staleTime: 30000,
  });
  if (!applies || jobProgress.isError || evidence.isError) return undefined;
  if (!jobProgress.data) return "pending";
  if (ids.length === 0) return { outstanding: job.permits_with_warnings, portalLimits: 0 };
  if (!evidence.data) return "pending";
  const split: WarningSplit = { outstanding: 0, portalLimits: 0 };
  for (const p of warned) {
    const shown = permitRefreshProgress(adapterKey, {
      permit_id: p.permit_id as string, job_id: job.id, job_status: job.status, job_trigger: job.trigger, phase: p.phase,
      files_total: p.files_total, files_captured: p.files_captured, files_pending: p.files_pending, files_failed: p.files_failed,
      reports_total: p.reports_total, reports_captured: p.reports_captured, reports_failed: p.reports_failed,
      error_code: p.error_code, message: p.message, started_at: p.started_at, finished_at: p.finished_at, updated_at: p.updated_at,
      next_attempt_at: null, last_success_at: null,
    }, evidence.data.get(p.permit_id as string));
    if (shown?.phase === "completed_with_warnings") split.outstanding += 1;
    else if (shown?.phase === "completed_with_portal_limits") split.portalLimits += 1;
  }
  return split;
}

function BatchLine({ job, adapterKey }: { job: SyncJobSummary; adapterKey: string }) {
  return <p className="tabular-nums">{batchLine(job, useWarningSplit(job, adapterKey))}</p>;
}

function useRefreshToast() {
  const { toast } = useToast();
  const qc = useQueryClient();
  return {
    onSuccess: (r: RefreshResult) => {
      const m = refreshResultMessage(r);
      toast({ title: m.title, description: m.detail });
      void qc.invalidateQueries({ queryKey: SYNC_QUERY_KEY });
    },
    onError: (e: unknown) => toast({ title: "Refresh not started", description: errorText(e), variant: "destructive" }),
  };
}

/**
 * One Refresh all button. On the Permit Queue, `sourceKey` is the jurisdiction filter
 * (`all`, or `adapter_key::jurisdiction`). "All jurisdictions" leaves the button disabled.
 * A selected jurisdiction refreshes only that source (`requestSourceRefresh(credential_id)`).
 * Admin rows omit `sourceKey` and pass the single source for that row.
 */
export function RefreshAllButton({ sources, sourceKey }: { sources: SyncSourceOverview[]; sourceKey?: string }) {
  const refreshable = sources.filter((s) => s.can_refresh && sourceAllowsManualRefresh(s.status));
  const chosen = sourceKey !== undefined
    ? refreshSourceForQueueFilter(refreshable, sourceKey)
    : refreshable.length === 1 ? refreshable[0] : null;
  const awaitingJurisdiction = !chosen && (sourceKey === "all" || sourceKey === "" || (sourceKey === undefined && refreshable.length > 1));
  const [target, setTarget] = useState<SyncSourceOverview | null>(null);
  const handlers = useRefreshToast();
  const run = useMutation({ mutationFn: (credentialId: string) => requestSourceRefresh(credentialId), ...handlers });
  if (!refreshable.length || (!chosen && !awaitingJurisdiction)) return null;
  const confirmation = target ? refreshAllConfirmation(target) : null;
  return (
    <>
      <Button
        variant="secondary"
        disabled={run.isPending || !chosen}
        title={chosen ? undefined : "Select a jurisdiction"}
        data-refresh-credential={chosen?.credential_id}
        onClick={() => { if (chosen) setTarget(chosen); }}
      >
        <RefreshCw className="mr-2 h-4 w-4" />
        {chosen && chosen.permit_count === 0 ? "Run portal sync" : "Refresh all"}
      </Button>
      <AlertDialog open={!!target} onOpenChange={(o) => { if (!o) setTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {confirmation?.body.map((line) => <p key={line}>{line}</p>)}
                {confirmation?.joins ? <p className="font-medium text-foreground">{confirmation.joins}</p> : null}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (target) run.mutate(target.credential_id); setTarget(null); }}>
              {confirmation?.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** One banner per source with a refresh queued or running: phase, recorded counts, current permit, cancel. */
export function SyncBatchBanner({ sources }: { sources: SyncSourceOverview[] }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const cancel = useMutation({
    mutationFn: (jobId: string) => cancelSyncJob(jobId),
    onSuccess: () => {
      toast({ title: "Refresh cancelled", description: "Files and reports already captured are kept." });
      void qc.invalidateQueries({ queryKey: SYNC_QUERY_KEY });
    },
    onError: (e) => toast({ title: "Could not cancel", description: errorText(e), variant: "destructive" }),
  });
  const open = sources.map((s) => ({ s, job: sourceOpenJob(s) })).filter((x) => x.job);
  if (!open.length) return null;
  return (
    <div className="space-y-2">
      {open.map(({ s, job }) => job && (
        <div key={s.credential_id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3" data-sync-banner>
          <div className="min-w-0 space-y-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{s.jurisdiction}</span>
              <StatusPill tone={jobTone(job.status)}>{jobStateLabel(job)}</StatusPill>
              <span className="text-muted-foreground">{job.scope === "all" ? "All permits" : "Selected permits"} · {job.trigger === "scheduled" ? "scheduled" : "requested"} {formatTimestamp(job.created_at)}</span>
            </div>
            <BatchLine job={job} adapterKey={s.adapter_key} />
            {job.status === "running" && job.current_permit_number ? <p className="text-muted-foreground">Now: {job.current_permit_number}</p> : null}
            {job.status === "retry_wait" ? <p className="text-muted-foreground">Next attempt {formatTimestamp(job.next_attempt_at)} (attempt {job.attempt_count} of {job.max_attempts} used)</p> : null}
            {s.queued_job && s.active_job ? <p className="text-muted-foreground">Another refresh is queued after this one ({s.queued_job.permits_total} permits).</p> : null}
          </div>
          {s.can_refresh ? (
            <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate(job.id)}>Cancel refresh</Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function RefreshPermitButton({ permitId, progress, size = "sm" }: { permitId: string; progress?: PermitProgress | null; size?: "sm" | "default" }) {
  const handlers = useRefreshToast();
  const run = useMutation({ mutationFn: () => requestPermitRefresh(permitId), ...handlers });
  const busy = isPermitBusy(progress);
  return (
    <Button size={size} variant="outline" disabled={run.isPending || busy} onClick={() => run.mutate()} title={busy ? phaseLabel(progress?.phase) : "Refresh this permit from the portal"}>
      {run.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
      {busy ? phaseLabel(progress?.phase) : "Refresh"}
    </Button>
  );
}

/** Compact cell for the queue list: phase, counts, last successful refresh. */
export function PermitSyncCell({ progress }: { progress?: PermitProgress | null }) {
  if (!progress || (!progress.phase && !progress.last_success_at)) return <span className="text-xs text-muted-foreground">Not refreshed yet</span>;
  const counts = permitCountsLine(progress);
  return (
    <div className="space-y-0.5 text-xs">
      {progress.phase ? <StatusPill tone={phaseTone(progress.phase)}>{phaseLabel(progress.phase)}</StatusPill> : null}
      {counts ? <p className="tabular-nums text-muted-foreground">{counts}</p> : null}
      {progress.message && progress.phase && MESSAGE_PERMIT_PHASES.has(progress.phase) ? (
        <p className="max-w-[260px] truncate text-muted-foreground" title={progress.message}>{progress.message}</p>
      ) : null}
      {progress.portal_note && progress.phase === "completed_with_warnings" ? (
        <p className="max-w-[260px] truncate text-muted-foreground" title={progress.portal_note} data-portal-note>{progress.portal_note}</p>
      ) : null}
      {progress.last_success_at ? <p className="text-muted-foreground">Last refreshed {formatTimestamp(progress.last_success_at)}</p> : null}
    </div>
  );
}

/** Detail-page block above the tabs. */
export function PermitSyncPanel({ progress, action }: { progress?: PermitProgress | null; action?: React.ReactNode }) {
  const counts = permitCountsLine(progress);
  const tone = phaseTone(progress?.phase);
  const detail = (
    <div className="space-y-1">
      {counts ? <p className="tabular-nums">{counts}</p> : null}
      <p>Last successful refresh: {progress?.last_success_at ? formatTimestamp(progress.last_success_at) : "never"}</p>
      {progress?.phase === "retrying" && progress.next_attempt_at ? <p>Next attempt {formatTimestamp(progress.next_attempt_at)}</p> : null}
      {progress?.message && (progress.phase === "failed" || progress.phase === "completed_with_warnings" || progress.phase === "completed_with_portal_limits" || progress.phase === "completed") ? <p>{progress.message}</p> : null}
      {progress?.portal_note && progress.phase === "completed_with_warnings" ? <p data-portal-note>{progress.portal_note}</p> : null}
    </div>
  );
  return (
    <div className="flex flex-wrap items-start justify-between gap-3" data-permit-sync-panel>
      <AlertBanner className="min-w-[280px] flex-1" tone={tone === "info" ? "info" : tone} title={`Portal refresh: ${phaseLabel(progress?.phase)}`} detail={detail} />
      {action}
    </div>
  );
}
