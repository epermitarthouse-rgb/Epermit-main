import { useState, type ReactNode } from "react";
import { FreshnessPill, HistoryView, formatTimestamp } from "@/components/permits/PermitRepositoryViews";
import {
  FileViewAction,
  FilesSectionView,
  PermitDiagnosticsView,
  ReviewsSectionView,
  type ReportsActions,
} from "@/components/permits/PermitSectionViews";
import {
  arlingtonSections,
  eplanFolderIds,
  groupTitle,
  infoGroups,
  inspectionRows,
  isEplanDoc,
  isEplanFolder,
  isPayment,
  isProjectInfo,
  isRelated,
  relatedRecordRows,
  type ArlingtonSection,
  type ArlingtonSectionKey,
} from "@/lib/arlingtonNavigation";
import { currentRows, type PermitDetail } from "@/lib/centralPermits";
import { snapshotsFor } from "@/lib/permitSections";
import type { PermitQueueTab } from "@/lib/permitQueue";

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

type PanelId = ArlingtonSectionKey | "history" | "diagnostics";

function initialPanel(tab?: PermitQueueTab | "history" | "diagnostics"): PanelId {
  switch (tab) {
    case "files": return "attachments";
    case "info":
    case "status": return "record_details";
    case "reviews":
    case "reports": return "plan_review";
    case "history": return "history";
    case "diagnostics": return "diagnostics";
    default: return "processing_status";
  }
}

function headerOf(snapshots: Row[]): Row {
  const payload = snapshotsFor(snapshots, "status")[0]?.payload;
  if (!payload || typeof payload !== "object") return {};
  const header = (payload as Row).header;
  return header && typeof header === "object" ? (header as Row) : {};
}

/** Accela prints dates as MM/DD/YYYY. A missing date is the portal's empty placeholder, not a real due date. */
function accelaDate(value: unknown): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(value));
  return match ? `${match[2]}/${match[3]}/${match[1]}` : "";
}

const HISTORY_SUBTYPE = "Review Status & History";

/** The module is the last part of an Accela portal record id ("25REC-00000-0080Q|Zoning"). */
function moduleOfRecordId(id: unknown): string {
  const text = str(id);
  const at = text.lastIndexOf("|");
  return at >= 0 ? text.slice(at + 1).trim() : "";
}

/** Rows the portal no longer lists, shown as they were captured. */
function asCaptured(rows: Row[]): Row[] {
  return rows.map((row) => ({ ...row, removed_at: null }));
}

const NOTICE_TONE: Record<ArlingtonSection["state"], string> = {
  available: "border-sky-200 bg-sky-50 text-sky-900",
  empty: "border-border bg-muted/40 text-muted-foreground",
  unavailable: "border-slate-300 bg-slate-50 text-slate-700",
  inaccessible: "border-amber-300 bg-amber-50 text-amber-900",
  not_captured: "border-border bg-muted/40 text-muted-foreground",
};

const STATE_LABEL: Record<ArlingtonSection["state"], string> = {
  available: "Captured",
  empty: "Empty on portal",
  unavailable: "Not offered by the portal",
  inaccessible: "Did not open on the last sync",
  not_captured: "Not captured",
};

/** Why a section shows no rows, or why its rows are from an earlier capture. Nothing for a section that was read. */
function SectionNotice({ section }: { section: ArlingtonSection }) {
  if (section.state === "available" || !section.reason) return null;
  return (
    <div className={`border px-3 py-2 text-sm ${NOTICE_TONE[section.state]}`} data-section-notice={section.state}>
      <span className="font-semibold">{section.historical ? "Earlier capture" : STATE_LABEL[section.state]}.</span>{" "}
      {section.reason}
    </div>
  );
}

function EarlierFiles({ docs, open, onViewDocument, busyDocumentId }: { docs: Row[]; open: boolean; onViewDocument?: (doc: Row) => void; busyDocumentId?: string | null }) {
  if (!docs.length) return null;
  return (
    <details open={open} className="border" data-earlier-files>
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">Captured earlier, no longer listed by the portal ({docs.length})</summary>
      <ul className="divide-y px-3 pb-2">
        {docs.map((doc) => (
          <li key={str(doc.id) || str(doc.portal_file_id)} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
            <span className="break-all">
              {str(doc.file_name) || str(doc.portal_file_id)}
              {str(doc.folder_name) ? <span className="ml-2 text-xs text-muted-foreground">{str(doc.folder_name)}</span> : null}
            </span>
            <FileViewAction doc={doc} onView={onViewDocument} busy={busyDocumentId === str(doc.id)} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function stageMark(state: string): { mark: string; label: string } {
  if (/previously/i.test(state)) return { mark: "*", label: "Previously active" };
  if (/complete/i.test(state)) return { mark: "✓", label: "Complete" };
  return { mark: "•", label: "Listed" };
}

function taskLines(task: Row): string[] {
  const who = str(task.group_name);
  const status = str(task.status) || str(task.name);
  const due = accelaDate(task.due_at);
  const when = accelaDate(task.started_at);
  const lines: string[] = [];
  if (due || who) {
    const duePart = due ? `Due on ${due}` : "No due date";
    lines.push(who ? `${duePart}, assigned to ${who}` : duePart);
  }
  if (status) {
    const on = when ? ` on ${when}` : "";
    const by = who ? ` by ${who}` : "";
    lines.push(`Marked as ${status}${on}${by}`);
  }
  return lines;
}

function Bar({ children }: { children: ReactNode }) {
  return <h2 className="bg-[#1f6ca8] px-3 py-2 text-sm font-semibold text-white">{children}</h2>;
}

function keepDetailField(field: Row): boolean {
  const label = str(field.label).trim();
  if (!label || /loading\.\.\.|recent searches|phone|e-?mail|fax/i.test(label)) return false;
  return /^(work location|owner|applicant|project description|description|address|licensed professional|contractor|record type|application name)$/i.test(label) || /^lot\b/i.test(label);
}

function Field({ label, value }: { label: string; value: string }) {
  if (!value) return null;
  return <p className="text-sm"><span className="font-semibold">{label}</span> {value}</p>;
}

export function ArlingtonRecordView({
  detail: d,
  isAdmin,
  defaultTab,
  panel: panelProp,
  actions,
  linksPanel,
  analysisSummary,
  analysisDiagnostics,
  onViewDocument,
  busyDocumentId,
}: {
  detail: PermitDetail;
  isAdmin: boolean;
  defaultTab?: PermitQueueTab | "history" | "diagnostics";
  /** Opens one portal section directly. The Permit Queue page uses defaultTab. */
  panel?: PanelId;
  actions?: ReactNode;
  linksPanel?: ReactNode;
  analysisSummary?: ReactNode;
  analysisDiagnostics?: ReactNode;
  onViewDocument?: (doc: Row) => void;
  busyDocumentId?: string | null;
  reportsActions?: ReportsActions;
}) {
  const p = d.permit;
  const sections = arlingtonSections(d);
  const nav = new Map(sections.map((s) => [s.key, s]));
  const navOf = (key: ArlingtonSectionKey) => nav.get(key)!;
  const requested = panelProp ?? initialPanel(defaultTab);
  const [chosen, setPanel] = useState<PanelId>(requested);
  // A section the portal does not offer for this record is never opened, even from a link.
  const panel: PanelId = chosen === "history" || chosen === "diagnostics" || nav.get(chosen)?.shown ? chosen : "processing_status";
  const section = (name: string) => d.sections.find((row) => row.section === name) ?? null;
  const header = headerOf(d.snapshots);
  const groups = infoGroups(d.snapshots);
  const detailGroups = groups.filter((group) => !isRelated(group) && !isProjectInfo(group) && !isPayment(group));
  const relatedRows = groups.filter(isRelated).flatMap(relatedRecordRows);
  const projectInfo = groups.filter(isProjectInfo);
  const payments = groups.filter(isPayment);
  const workflows = currentRows(d.workflows);
  const tasks = currentRows(d.tasks);
  const inspections = inspectionRows(d.tasks);
  const processing = tasks.filter((task) => str(task.workflow_portal_id) !== "Inspections");
  const reviewHistory = workflows
    .filter((row) => str(row.subtype) === HISTORY_SUBTYPE)
    .sort((a, b) => Number(b.version_num ?? 0) - Number(a.version_num ?? 0) || str(a.name).localeCompare(str(b.name)));
  const stages = workflows.filter((row) => str(row.name) && str(row.name) !== "Inspections" && str(row.subtype) !== HISTORY_SUBTYPE);
  const extraStages = [...new Set(processing.map((task) => str(task.workflow_portal_id)).filter(Boolean))]
    .filter((name) => !stages.some((row) => str(row.name) === name));
  const folders = currentRows(d.folders);
  const documents = currentRows(d.documents);
  const eplanIds = eplanFolderIds(d.folders);
  const eplanFolders = folders.filter(isEplanFolder);
  const attachmentFolders = folders.filter((folder) => !isEplanFolder(folder));
  const eplanDocs = documents.filter((doc) => isEplanDoc(doc, eplanIds));
  const attachmentDocs = documents.filter((doc) => !isEplanDoc(doc, eplanIds));
  const earlierDocs = d.documents.filter((doc) => doc.removed_at);
  const earlierEplanDocs = asCaptured(earlierDocs.filter((doc) => isEplanDoc(doc, eplanIds)));
  const earlierAttachmentDocs = asCaptured(earlierDocs.filter((doc) => !isEplanDoc(doc, eplanIds)));
  const plan = navOf("plan_review");
  const attachments = navOf("attachments");
  // While Plan Review is not offered, the stored ePlan files keep the folders they were captured in.
  const planFolders = plan.historical
    ? asCaptured(d.folders.filter(isEplanFolder)).map((folder) => (str(folder.portal_folder_id) === "eplan" ? { ...folder, files_count: null } : folder))
    : eplanFolders;
  const recordInfoItems = sections.filter((s) => s.menu === "record_info" && s.shown);
  const tabItems = sections.filter((s) => s.menu === "tab" && s.shown);
  const navMark = (s: ArlingtonSection) => (s.historical ? " (earlier capture)" : s.state === "inaccessible" ? " (did not open)" : "");
  const recordType = str(p.title);
  const workLocation = str(p.address) || detailGroups.flatMap((group) => Array.isArray(group.fields) ? (group.fields as Row[]) : [])
    .find((field) => /work location|address/i.test(str(field.label)) && str(field.value))?.value as string || "";
  const expiration = str(header.expirationRaw) || "";
  const status = str(header.statusRaw) || str(p.status_raw) || str(p.status);

  return (
    <div className="space-y-4" data-arlington-record>
      <div className="flex flex-wrap items-start justify-between gap-3 border bg-card px-4 py-3">
        <div className="space-y-1 text-[#1a3d6e]">
          <p className="text-lg font-semibold">Record {str(p.permit_number)}:</p>
          {recordType ? <h1 className="text-2xl font-semibold">{recordType}</h1> : null}
          <p className="text-base font-semibold">Record Status: {status || "—"}</p>
          {expiration ? <p className="text-base font-semibold">Expiration Date: {expiration}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <FreshnessPill lastSyncedAt={p.last_synced_at as string | null} />
          {actions}
        </div>
      </div>

      {analysisSummary}

      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-2 py-1">
        <nav className="flex flex-wrap items-center gap-1" aria-label="Portal record sections" data-arlington-nav>
          {recordInfoItems.length ? (
            <details className="relative">
              <summary className="cursor-pointer list-none px-3 py-1.5 text-sm font-medium">Record Info</summary>
              <div className="absolute z-10 mt-1 min-w-44 border bg-card py-1 shadow-sm">
                {recordInfoItems.map((s) => (
                  <button key={s.key} type="button" className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted" data-portal-section={s.key} data-section-state={s.state} onClick={() => setPanel(s.key)}>
                    {s.label}{navMark(s)}
                  </button>
                ))}
              </div>
            </details>
          ) : null}
          {tabItems.map((s) => (
            <button key={s.key} type="button" className="px-3 py-1.5 text-sm" data-portal-section={s.key} data-section-state={s.state} onClick={() => setPanel(s.key)}>
              {s.label}{navMark(s)}
            </button>
          ))}
        </nav>
        <div className="flex items-center gap-1 border-l pl-2" data-permitpilot-nav>
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">PermitPilot</span>
          <button type="button" className="px-2 py-1.5 text-xs text-muted-foreground" onClick={() => setPanel("history")}>History</button>
          {isAdmin ? <button type="button" className="px-2 py-1.5 text-xs text-muted-foreground" onClick={() => setPanel("diagnostics")}>Diagnostics</button> : null}
        </div>
      </div>

      {panel === "record_details" ? (
        <section className="space-y-4 border bg-card">
          <Bar>Work Location</Bar>
          <div className="space-y-2 px-3 pb-3">
            <p className="text-sm font-medium">{workLocation || "No work location was captured."}</p>
            <p className="text-xs text-muted-foreground">The county map stays on the portal. This page shows the captured address.</p>
          </div>
          <Bar>Record Details</Bar>
          <div className="space-y-3 px-3 pb-4">
            <Field label="Review type:" value={str(header.reviewType)} />
            <Field label="Module:" value={str(header.module) || moduleOfRecordId(p.portal_record_id)} />
            {detailGroups.map((group) => (
              <div key={groupTitle(group)} className="space-y-1">
                {groupTitle(group) && groupTitle(group) !== "Record Details" ? <h3 className="text-sm font-semibold">{groupTitle(group)}</h3> : null}
                {Array.isArray(group.fields) ? (group.fields as Row[]).filter(keepDetailField).map((field) => (
                  <Field key={str(field.label)} label={`${str(field.label)}:`} value={str(field.value)} />
                )) : null}
              </div>
            ))}
            {!detailGroups.length && !str(p.address) ? <SectionNotice section={navOf("record_details")} /> : null}
          </div>
        </section>
      ) : null}

      {panel === "processing_status" ? (
        <section className="border bg-card">
          <Bar>Processing Status</Bar>
          <div className="divide-y">
            {stages.map((stage) => {
              const name = str(stage.name);
              const mark = stageMark(str(stage.state));
              const rows = processing.filter((task) => str(task.workflow_portal_id) === name);
              return (
                <details key={str(stage.id) || name} className="px-3 py-2">
                  <summary className="cursor-pointer text-sm">
                    <span className="mr-2 inline-block w-4 text-center" title={mark.label}>{mark.mark}</span>
                    {name}
                    <span className="sr-only">{mark.label}</span>
                  </summary>
                  <div className="space-y-3 py-2 pl-8">
                    {rows.map((task) => (
                      <div key={str(task.id)} className="border-b pb-2 text-sm italic">
                        {taskLines(task).map((line) => <p key={line}>{line}</p>)}
                      </div>
                    ))}
                    {!rows.length ? <p className="text-sm text-muted-foreground">This stage has no captured tasks.</p> : null}
                  </div>
                </details>
              );
            })}
            {extraStages.map((name) => (
              <details key={name} className="px-3 py-2">
                <summary className="cursor-pointer text-sm"><span className="mr-2">•</span>{name}</summary>
                <div className="space-y-3 py-2 pl-8">
                  {processing.filter((task) => str(task.workflow_portal_id) === name).map((task) => (
                    <div key={str(task.id)} className="text-sm italic">
                      {taskLines(task).map((line) => <p key={line}>{line}</p>)}
                    </div>
                  ))}
                </div>
              </details>
            ))}
            {!stages.length && !extraStages.length ? <div className="px-3 py-3"><SectionNotice section={navOf("processing_status")} /></div> : null}
          </div>
        </section>
      ) : null}

      {panel === "related_records" ? (
        <section className="border bg-card">
          <Bar>Related Records</Bar>
          <div className="px-3 py-3">
            {relatedRows.length ? (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-1 pr-3">Permit</th>
                    <th className="py-1 pr-3">Type</th>
                    <th className="py-1 pr-3">Module</th>
                    <th className="py-1 pr-3">Status</th>
                    <th className="py-1">Date</th>
                  </tr>
                </thead>
                <tbody>
                  {relatedRows.map((row) => (
                    <tr key={[str(row.permitNumber), str(row.recordType), str(row.module), str(row.dateRaw)].join("|")} className="border-b">
                      <td className="py-1 pr-3">{str(row.permitNumber)}</td>
                      <td className="py-1 pr-3">{str(row.recordType) || "—"}</td>
                      <td className="py-1 pr-3">{str(row.module) || "—"}</td>
                      <td className="py-1 pr-3">{str(row.statusRaw) || "—"}</td>
                      <td className="py-1">{str(row.dateRaw) || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <SectionNotice section={navOf("related_records")} />}
          </div>
        </section>
      ) : null}

      {panel === "attachments" ? (
        <section className="border bg-card">
          <Bar>Attachments</Bar>
          <div className="space-y-3 px-3 py-3">
            <SectionNotice section={attachments} />
            {attachmentDocs.length || attachments.state === "available" ? (
              <FilesSectionView folders={attachmentFolders} documents={attachmentDocs} state={section("files")} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} keepSameNameFiles />
            ) : null}
            <EarlierFiles docs={earlierAttachmentDocs} open={!attachmentDocs.length} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} />
          </div>
        </section>
      ) : null}

      {panel === "inspections" ? (
        <section className="border bg-card">
          <Bar>Inspections</Bar>
          <div className="space-y-2 px-3 py-3">
            {inspections.length ? inspections.map((row) => (
              <p key={str(row.id)} className="text-sm">
                <span className="font-semibold">{str(row.status) || "Inspection"}</span>
                {" "}{str(row.name)}
                {accelaDate(row.started_at) ? ` on ${accelaDate(row.started_at)}` : ""}
              </p>
            )) : <SectionNotice section={navOf("inspections")} />}
          </div>
        </section>
      ) : null}

      {panel === "payments" ? (
        <section className="border bg-card">
          <Bar>Payments</Bar>
          <div className="space-y-2 px-3 py-3 text-sm">
            {payments.length ? payments.map((group) => (
              <div key={groupTitle(group)}>
                {Array.isArray(group.fields) ? (group.fields as Row[]).map((field) => (
                  <Field key={str(field.label)} label={`${str(field.label)}:`} value={str(field.value)} />
                )) : null}
              </div>
            )) : <SectionNotice section={navOf("payments")} />}
          </div>
        </section>
      ) : null}

      {panel === "plan_review" ? (
        <section className="space-y-4 border bg-card">
          <Bar>Plan Review</Bar>
          <div className="space-y-4 px-3 py-3">
            <SectionNotice section={plan} />
            {projectInfo.map((group) => (
              <div key={groupTitle(group)} className="space-y-1">
                <h3 className="text-sm font-semibold">{groupTitle(group)}</h3>
                {Array.isArray(group.fields) ? (group.fields as Row[]).map((field) => (
                  <Field key={str(field.label)} label={`${str(field.label)}:`} value={str(field.value)} />
                )) : null}
              </div>
            ))}
            {eplanDocs.length || plan.state === "available" ? (
              <FilesSectionView folders={planFolders} documents={eplanDocs} state={section("files")} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} keepSameNameFiles />
            ) : null}
            <EarlierFiles docs={earlierEplanDocs} open={!eplanDocs.length} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} />
            {reviewHistory.length ? (
              <div className="space-y-2" data-review-history>
                <h3 className="text-sm font-semibold">Review Status & History ({reviewHistory.length})</h3>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="py-1 pr-3">Review Cycle #</th>
                      <th className="py-1 pr-3">Review Group</th>
                      <th className="py-1 pr-3">Decision</th>
                      <th className="py-1 pr-3">Cycle</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reviewHistory.map((row) => (
                      <tr key={str(row.id) || str(row.portal_workflow_id)} className="border-b" data-review-history-row>
                        <td className="py-1 pr-3">{str(row.version_num) || "—"}</td>
                        <td className="py-1 pr-3">{str(row.coordinator_group) || str(row.name) || "—"}</td>
                        <td className="py-1 pr-3">{str(row.state) || "—"}</td>
                        <td className="py-1 pr-3">
                          {[accelaDate(row.started_at), accelaDate(row.completed_at)].filter(Boolean).join(" - ") || "—"}
                          {str(row.version_title) ? ` (${str(row.version_title)})` : ""}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {d.comments.length || plan.state === "available" ? (
              <>
                <h3 className="text-sm font-semibold">Review Comments ({currentRows(d.comments).length})</h3>
                <ReviewsSectionView comments={d.comments} responses={d.responses} state={section("reviews")} />
              </>
            ) : null}
          </div>
        </section>
      ) : null}

      {panel === "history" ? (
        <section className="border bg-card">
          <Bar>History</Bar>
          <div className="px-3 py-3">
            <p className="mb-2 text-xs text-muted-foreground">Latest {d.changes.length} changes. Last synced {formatTimestamp(p.last_synced_at)}.</p>
            <HistoryView changes={d.changes} />
          </div>
        </section>
      ) : null}

      {panel === "diagnostics" && isAdmin ? (
        <section className="border bg-card">
          <Bar>Diagnostics</Bar>
          <div className="px-3 py-3">
            <PermitDiagnosticsView isAdmin={isAdmin} detail={d} />
            {analysisDiagnostics}
          </div>
        </section>
      ) : null}

      {linksPanel ? <div className="border bg-card p-3">{linksPanel}</div> : null}
    </div>
  );
}
