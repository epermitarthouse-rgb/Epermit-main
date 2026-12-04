import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2 } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { AlertBanner } from "@/components/design/ProductPrimitives";
import { LocalInspectionBanner } from "@/components/permits/LocalInspectionBanner";
import { PermitCommentAnalysisDiagnostics, PermitCommentAnalysisSummary } from "@/components/permits/PermitCommentAnalysisPanel";
import { PermitJsonExportButton } from "@/components/permits/PermitExportButtons";
import { PermitDownstreamMatrixView, usePermitDownstreamMatrix } from "@/components/permits/PermitDownstreamMatrix";
import { PermitQueueDetailView } from "@/components/permits/PermitQueueDetailView";
import { ReportContentBody } from "@/components/permits/PermitSectionViews";
import { PermitSyncPanel, RefreshPermitButton, usePermitProgress, useSyncOverview } from "@/components/permits/PermitSyncControls";
import { PermitProjectLinksPanel } from "@/components/permits/ProjectPermitLinkPanel";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAdmin } from "@/hooks/useRequireAdmin";
import { useToast } from "@/hooks/use-toast";
import {
  confirmViewerErrorReports,
  createPermitObjectSignedUrl,
  currentRows,
  listReportContentVersions,
  loadPermitDetail,
  loadReportContent,
  loadReportExportPaths,
} from "@/lib/centralPermits";
import { openStoredObject } from "@/lib/permitObjectOpen";
import { PERMIT_QUEUE_PATH } from "@/lib/permitQueue";
import { permitRefreshProgress, usesPortalLimitRules } from "@/lib/permitRefreshStatus";
import { isPermitBusy } from "@/lib/permitSync";

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Opens a stored object (file copy or report export) in a new tab through a short-lived signed URL.
 * The tab is opened before the request so the browser treats it as a user action; on failure it is
 * closed again and the user is told in plain language.
 */
function useOpenPermitObject() {
  const { toast } = useToast();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const open = async (path: string, key: string = path) => {
    setBusyKey(key);
    try {
      await openStoredObject(path, {
        openTab: () => window.open("about:blank", "_blank"),
        signUrl: createPermitObjectSignedUrl,
        notify: (description, kind) =>
          toast({ title: kind === "blocked" ? "Pop-up blocked" : "Could not open this file", description, variant: "destructive" }),
      });
    } finally {
      setBusyKey(null);
    }
  };
  return { open, busyKey };
}

function ReportViewer({ permitId, report, onOpenFile }: { permitId: string; report: Row; onOpenFile: (path: string) => void }) {
  const contentId = str(report.latest_content_id);
  const reportKey = str(report.report_key);
  const content = useQuery({
    queryKey: ["central-permits", "report-content", contentId],
    queryFn: () => loadReportContent(contentId),
    enabled: !!contentId,
    staleTime: Infinity,
  });
  const versions = useQuery({
    queryKey: ["central-permits", "report-versions", permitId, reportKey],
    queryFn: () => listReportContentVersions(permitId, reportKey),
    enabled: !!reportKey,
    staleTime: Infinity,
  });
  if (content.isLoading) {
    return (
      <div className="flex justify-center py-6 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading report…
      </div>
    );
  }
  if (content.error) return <AlertBanner tone="bad" title="Could not load the report" detail={errorText(content.error)} />;
  return <ReportContentBody report={report} content={content.data ?? null} versions={versions.data ?? []} onOpenFile={onOpenFile} />;
}

/** Permit Queue detail page (D-064). Read-only; no portal credential is needed to view. */
export default function PermitDetailPage() {
  const { permitId = "" } = useParams();
  const { user } = useAuth();
  const { isAdmin } = useRequireAdmin();
  const { open, busyKey } = useOpenPermitObject();
  const result = useQuery({
    queryKey: ["central-permits", "detail", permitId],
    queryFn: () => loadPermitDetail(permitId),
    enabled: !!user && !!permitId,
  });
  const overview = useSyncOverview(!!user);
  const hasSources = (overview.data ?? []).length > 0;
  const canRefresh = (overview.data ?? []).some((s) => s.can_refresh);
  const progress = usePermitProgress(permitId ? [permitId] : [], !!user && hasSources);
  const permitProgress = progress.data?.get(permitId) ?? null;

  const qc = useQueryClient();
  const wasBusy = useRef(false);
  const busy = isPermitBusy(permitProgress);
  useEffect(() => {
    if (wasBusy.current && !busy) void qc.invalidateQueries({ queryKey: ["central-permits", "detail", permitId] });
    wasBusy.current = busy;
  }, [busy, permitId, qc]);

  const detail = result.data ?? null;
  const reportContentIds = currentRows(detail?.reports ?? []).map((r) => str(r.latest_content_id)).filter(Boolean);
  const reportExports = useQuery({
    queryKey: ["central-permits", "report-exports", permitId, reportContentIds.join(",")],
    queryFn: () => loadReportExportPaths(reportContentIds),
    enabled: !!user && !!detail && reportContentIds.length > 0,
    staleTime: 60_000,
  });
  // Failed reports whose stored text is the report server's own error page are a portal limitation, not our capture.
  const viewerErrorCandidates = usesPortalLimitRules(detail?.permit.adapter_key)
    ? currentRows(detail?.reports ?? [])
        .filter((r) => r.content_status === "failed" && /report rendered without an exported file/i.test(str(r.content_error)))
        .map((r) => ({ permit_id: permitId, report_key: str(r.report_key) }))
    : [];
  const viewerErrors = useQuery({
    queryKey: ["central-permits", "report-viewer-errors", permitId, viewerErrorCandidates.map((c) => c.report_key).join(",")],
    queryFn: async () => (await confirmViewerErrorReports(viewerErrorCandidates)).get(permitId) ?? new Set<string>(),
    enabled: !!user && viewerErrorCandidates.length > 0,
    staleTime: 60_000,
  });
  const downstream = usePermitDownstreamMatrix(
    permitId,
    detail?.permit.jurisdiction,
    detail?.comments,
    detail?.responses,
    !!user && !!detail,
  );

  const back = (
    <Button asChild variant="ghost" size="sm">
      <Link to={PERMIT_QUEUE_PATH}><ArrowLeft className="mr-2 h-4 w-4" />Permit Queue</Link>
    </Button>
  );

  if (result.isLoading) {
    return (
      <div className="flex justify-center py-16 text-muted-foreground">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading permit…
      </div>
    );
  }
  if (result.error) {
    return (
      <div className="space-y-4">
        {back}
        <AlertBanner tone="bad" title="Could not load permit" detail={errorText(result.error)} />
      </div>
    );
  }
  const d = result.data;
  if (!d) {
    return (
      <div className="space-y-4">
        {back}
        <AlertBanner tone="default" title="Permit not found" detail="It does not exist, or you have not been granted access to it." />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {back}
      <LocalInspectionBanner />
      {hasSources ? (
        <PermitSyncPanel
          progress={permitRefreshProgress(d.permit.adapter_key, permitProgress, {
            statusRaw: d.permit.status_raw,
            reviewCycle: d.permit.review_cycle,
            sections: d.sections,
            documents: currentRows(d.documents).filter((doc) => doc.download_status !== "stored"),
            reports: currentRows(d.reports).filter((r) => r.content_status !== "captured"),
            viewerErrorReportKeys: viewerErrors.data,
          })}
          action={canRefresh ? <RefreshPermitButton permitId={permitId} progress={permitProgress} size="default" /> : null}
        />
      ) : null}
      <PermitQueueDetailView
        detail={d}
        isAdmin={isAdmin}
        viewerErrorReportKeys={viewerErrors.data}
        actions={<PermitJsonExportButton permitId={permitId} />}
        linksPanel={
          <PermitProjectLinksPanel
            permitId={permitId}
            downstream={
              <PermitDownstreamMatrixView
                permitNumber={str(d.permit.permit_number)}
                rows={downstream.rows}
                links={downstream.links}
                insightsNote={downstream.insightsNote}
              />
            }
          />
        }
        analysisSummary={<PermitCommentAnalysisSummary permitId={permitId} />}
        analysisDiagnostics={isAdmin ? <PermitCommentAnalysisDiagnostics permitId={permitId} /> : null}
        onViewDocument={(doc) => void open(str(doc.storage_path), str(doc.id))}
        busyDocumentId={busyKey}
        reportsActions={{
          exports: reportContentIds.length ? (reportExports.data ?? null) : {},
          exportsError: reportExports.error ? errorText(reportExports.error) : null,
          onOpenFile: (path) => void open(path),
          busyKey,
          renderDetails: (report) => <ReportViewer permitId={permitId} report={report} onOpenFile={(path) => void open(path)} />,
        }}
      />
    </div>
  );
}
