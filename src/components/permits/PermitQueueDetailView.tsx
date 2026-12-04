import type { ReactNode } from "react";
import { ArlingtonRecordView } from "@/components/permits/ArlingtonRecordView";
import { AlertBanner, PageHeader, Panel, StatCard, StatusPill } from "@/components/design/ProductPrimitives";
import { FreshnessPill, HistoryView, formatTimestamp } from "@/components/permits/PermitRepositoryViews";
import {
  ExtractionStatusPill,
  FilesSectionView,
  InfoSectionView,
  PermitDiagnosticsView,
  ReportsSectionView,
  type ReportsActions,
  ReviewsSectionView,
  StatusSectionView,
  TasksSectionView,
  WorkflowsSectionView,
} from "@/components/permits/PermitSectionViews";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { currentRows, type PermitDetail } from "@/lib/centralPermits";
import { classifySectionState, sectionStateMap, type PermitSection } from "@/lib/permitSections";
import { classifyDocument, classifyReport, portalLimitedSections, usesPortalLimitRules } from "@/lib/permitRefreshStatus";
import {
  PERMIT_QUEUE_TABS,
  filesContentPill,
  queueTabLabel,
  reportsContentPill,
  type ContentPill,
  type PermitQueueTab,
} from "@/lib/permitQueue";

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** The stored sections behind each portal tab. Tasks also carries the workflows, as on the portal. */
const TAB_SECTIONS: Record<PermitQueueTab, PermitSection[]> = {
  tasks: ["tasks", "workflows"],
  files: ["files"],
  status: ["status"],
  info: ["info"],
  reports: ["reports"],
  reviews: ["reviews"],
};

export interface PermitQueueDetailViewProps {
  detail: PermitDetail;
  isAdmin: boolean;
  defaultTab?: PermitQueueTab | "history" | "diagnostics";
  /** Header actions (admin export). */
  actions?: ReactNode;
  /** Linked projects panel (project_permits); the Downstream matrix opens from a button inside it. */
  linksPanel?: ReactNode;
  /** Permit-level comment analysis state, in plain language (D-121). */
  analysisSummary?: ReactNode;
  /** Admin Diagnostics tab: comment analysis versions, failures and cost. */
  analysisDiagnostics?: ReactNode;
  onViewDocument?: (doc: Row) => void;
  busyDocumentId?: string | null;
  /** Reports tab: stored exports, the open helper and the row-details viewer. Omit for a read-only list. */
  reportsActions?: ReportsActions;
  /** report_keys whose stored rendering is the report server's own error page (a portal limitation). */
  viewerErrorReportKeys?: ReadonlySet<string>;
}

/** Permit Queue detail (D-064): tabs in the DC portal's order, read-only, diagnostics for admins only. */
export function PermitQueueDetailView({
  detail: d,
  isAdmin,
  defaultTab = "tasks",
  actions,
  linksPanel,
  analysisSummary,
  analysisDiagnostics,
  onViewDocument,
  busyDocumentId,
  reportsActions,
  viewerErrorReportKeys,
}: PermitQueueDetailViewProps) {
  if (str(d.permit.adapter_key) === "arlington-accela") {
    return (
      <ArlingtonRecordView
        detail={d}
        isAdmin={isAdmin}
        defaultTab={defaultTab}
        actions={actions}
        linksPanel={linksPanel}
        analysisSummary={analysisSummary}
        analysisDiagnostics={analysisDiagnostics}
        onViewDocument={onViewDocument}
        busyDocumentId={busyDocumentId}
        reportsActions={reportsActions}
      />
    );
  }
  const p = d.permit;
  const tabLabel = (t: PermitQueueTab) => queueTabLabel(p.adapter_key, t);
  const states = sectionStateMap(d.sections);
  const state = (s: PermitSection) => states.get(s) ?? null;
  const counts: Partial<Record<PermitQueueTab, number>> = {
    tasks: currentRows(d.tasks).length,
    files: currentRows(d.documents).length,
    reports: currentRows(d.reports).length,
    reviews: currentRows(d.comments).length,
  };
  const adapterKey = str(p.adapter_key);
  const portalRules = usesPortalLimitRules(adapterKey);
  /** Sections this portal limits (informational, not outstanding work); empty for portals without rules. */
  const portalSections = portalRules
    ? portalLimitedSections(adapterKey, { statusRaw: p.status_raw, reviewCycle: p.review_cycle, sections: d.sections, viewerErrorReportKeys })
    : new Set<string>();
  const contentPills: Partial<Record<PermitQueueTab, ContentPill | null>> = {
    files: filesContentPill(d.documents, adapterKey),
    reports: reportsContentPill(d.reports, adapterKey, viewerErrorReportKeys),
  };
  /** The section read state, unless it was read fine and the tab has content to count: then what is stored. */
  const tabPill = (t: PermitQueueTab) => {
    const read = classifySectionState(state(TAB_SECTIONS[t][0])).status;
    const content = contentPills[t];
    if (read === "ok" && content) return <StatusPill tone={content.tone} data-permit-content-pill={t}>{content.label}</StatusPill>;
    if (portalSections.has(TAB_SECTIONS[t][0])) return <StatusPill tone="default" data-permit-portal-limit={t}>Portal limitation</StatusPill>;
    return <ExtractionStatusPill status={read} />;
  };
  const incomplete = PERMIT_QUEUE_TABS.filter((t) =>
    TAB_SECTIONS[t].some((s) => {
      const c = classifySectionState(state(s)).status;
      return c !== "ok" && c !== "absent" && !portalSections.has(s);
    }),
  );
  const portalTabs = portalRules
    ? PERMIT_QUEUE_TABS.filter((t) =>
        !incomplete.includes(t) &&
        (TAB_SECTIONS[t].some((s) => portalSections.has(s)) ||
          (t === "files" && d.documents.some((doc) => !doc.removed_at && classifyDocument(adapterKey, doc) === "portal_limitation")) ||
          (t === "reports" && d.reports.some((r) => !r.removed_at && classifyReport(adapterKey, r, viewerErrorReportKeys) === "portal_limitation"))),
      )
    : [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={[str(p.jurisdiction), str(p.review_type)].filter(Boolean).join(" · ") || "Permit"}
        title={<span className="font-mono">{str(p.permit_number)}</span>}
        body={[str(p.description) || str(p.title), str(p.address)].filter(Boolean).join(" · ") || undefined}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="info">{str(p.status_raw) || str(p.status) || "Unknown"}</StatusPill>
            <FreshnessPill lastSyncedAt={p.last_synced_at as string | null} />
            {actions}
          </div>
        }
      />

      {p.removed_from_portal_at ? (
        <AlertBanner tone="warn" title="No longer listed on the portal" detail={`Last listed ${formatTimestamp(p.removed_from_portal_at)}. History is kept.`} />
      ) : null}
      {incomplete.length ? (
        <AlertBanner
          tone="warn"
          title="Some tabs are not fully captured"
          detail={`${incomplete.map((t) => tabLabel(t)).join(", ")}: see the status on each tab.`}
        />
      ) : null}
      {portalTabs.length ? (
        <AlertBanner
          tone="info"
          title="Some content is not available from the portal"
          detail={`${portalTabs.map((t) => tabLabel(t)).join(", ")}: the portal does not provide everything for these tabs, so there is nothing more for us to capture.`}
        />
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Unresolved comments" value={str(p.unresolved_comments) || "—"} />
        <StatCard label="Open tasks" value={str(p.uncompleted_tasks) || "—"} />
        <StatCard label="Files (portal total)" value={str(p.total_files) || "—"} />
        <StatCard label="Review cycle" value={str(p.review_cycle) || "—"} hint={`Last synced ${formatTimestamp(p.last_synced_at)}`} />
      </div>

      {analysisSummary}
      {linksPanel}

      <Tabs defaultValue={defaultTab}>
        <TabsList className="h-auto flex-wrap" data-permit-tabs>
          {PERMIT_QUEUE_TABS.map((t) => (
            <TabsTrigger key={t} value={t} className="gap-1" data-permit-tab={t}>
              {tabLabel(t)}
              {counts[t] !== undefined ? ` (${counts[t]})` : ""}
            </TabsTrigger>
          ))}
          <TabsTrigger value="history" data-permit-tab="history">History</TabsTrigger>
          {isAdmin ? <TabsTrigger value="diagnostics" data-permit-tab="diagnostics">Diagnostics</TabsTrigger> : null}
        </TabsList>
        {PERMIT_QUEUE_TABS.map((t) => (
          <TabsContent key={t} value={t}>
            <Panel title={tabLabel(t)} action={tabPill(t)}>
              {t === "tasks" ? (
                <div className="space-y-6">
                  <TasksSectionView tasks={d.tasks} state={state("tasks")} />
                  <WorkflowsSectionView workflows={d.workflows} state={state("workflows")} snapshots={d.snapshots} part="workflows" />
                </div>
              ) : null}
              {t === "files" ? (
                <FilesSectionView folders={d.folders} documents={d.documents} state={state("files")} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} adapterKey={adapterKey} />
              ) : null}
              {t === "status" ? (
                <div className="space-y-6">
                  <StatusSectionView permit={p} state={state("status")} snapshots={d.snapshots} />
                  <WorkflowsSectionView workflows={d.workflows} state={state("workflows")} snapshots={d.snapshots} part="steps" />
                </div>
              ) : null}
              {t === "info" ? <InfoSectionView permit={p} state={state("info")} snapshots={d.snapshots} /> : null}
              {t === "reports" ? (
                <ReportsSectionView reports={d.reports} state={state("reports")} actions={reportsActions} viewerErrorReportKeys={viewerErrorReportKeys} />
              ) : null}
              {t === "reviews" ? <ReviewsSectionView comments={d.comments} responses={d.responses} state={state("reviews")} /> : null}
            </Panel>
          </TabsContent>
        ))}
        <TabsContent value="history">
          <Panel title="History" eyebrow={`Latest ${d.changes.length} changes (the JSON export has all of them)`}>
            <HistoryView changes={d.changes} />
          </Panel>
        </TabsContent>
        {isAdmin ? (
          <TabsContent value="diagnostics">
            <Panel title="Diagnostics" eyebrow="Platform admins only">
              <PermitDiagnosticsView isAdmin={isAdmin} detail={d} />
            </Panel>
            {analysisDiagnostics}
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  );
}
