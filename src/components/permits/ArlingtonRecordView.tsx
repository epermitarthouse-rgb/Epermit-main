import { useState, type ReactNode } from "react";
import { FreshnessPill, HistoryView, formatTimestamp } from "@/components/permits/PermitRepositoryViews";
import {
  FilesSectionView,
  PermitDiagnosticsView,
  ReviewsSectionView,
  type ReportsActions,
} from "@/components/permits/PermitSectionViews";
import { currentRows, type PermitDetail } from "@/lib/centralPermits";
import { snapshotsFor } from "@/lib/permitSections";
import type { PermitQueueTab } from "@/lib/permitQueue";

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

type PanelId =
  | "record_details"
  | "processing_status"
  | "related_records"
  | "attachments"
  | "inspections"
  | "payments"
  | "plan_review"
  | "history"
  | "diagnostics";

const RECORD_INFO: Array<[PanelId, string]> = [
  ["record_details", "Record Details"],
  ["processing_status", "Processing Status"],
  ["related_records", "Related Records"],
  ["attachments", "Attachments"],
  ["inspections", "Inspections"],
];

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

function infoGroups(snapshots: Row[]): Row[] {
  const payload = snapshotsFor(snapshots, "info")[0]?.payload;
  if (!payload || typeof payload !== "object") return [];
  const groups = (payload as Row).groups;
  return Array.isArray(groups) ? (groups as Row[]) : [];
}

function groupTitle(group: Row): string {
  return str(group.title);
}

function isRelated(group: Row): boolean {
  return /related records/i.test(groupTitle(group));
}

/** The capture sometimes stores the ePlan project-info form in a Related Records row. */
function isProjectInfoDump(value: string): boolean {
  return value.length > 160 || /projec\s*info|is the work in a residential|\bCNT_\d|\bqty_dflu/i.test(value);
}

function relatedConfirmedEmpty(groups: Row[]): boolean {
  return groups.some((group) => isRelated(group) && group.confirmedEmpty === true);
}

function relatedRecordRows(group: Row): Row[] {
  const rows = Array.isArray(group.rows) ? (group.rows as Row[]) : [];
  return rows.filter((row) => {
    const permitNumber = str(row.permitNumber).trim();
    const recordType = str(row.recordType).trim();
    const moduleName = str(row.module).trim();
    const status = str(row.statusRaw).trim();
    const date = str(row.dateRaw).trim();
    if (!permitNumber || permitNumber.length > 40) return false;
    return ![permitNumber, recordType, moduleName, status, date].some(isProjectInfoDump);
  });
}

function isProjectInfo(group: Row): boolean {
  return /project information/i.test(groupTitle(group));
}

function isPayment(group: Row): boolean {
  return /payment|fee/i.test(groupTitle(group));
}

/** Accela prints dates as MM/DD/YYYY. A missing date is the portal's empty placeholder, not a real due date. */
function accelaDate(value: unknown): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(value));
  return match ? `${match[2]}/${match[3]}/${match[1]}` : "";
}

function isEplanFolder(folder: Row): boolean {
  return str(folder.portal_folder_id).startsWith("eplan") || /eplan/i.test(str(folder.name));
}

function eplanIds(folders: Row[]): Set<string> {
  return new Set(folders.filter(isEplanFolder).map((folder) => str(folder.portal_folder_id)));
}

function isEplanDoc(doc: Row, folders: Set<string>): boolean {
  return folders.has(str(doc.portal_folder_id)) || str(doc.portal_file_id).startsWith("eplan");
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
  const [panel, setPanel] = useState<PanelId>(panelProp ?? initialPanel(defaultTab));
  const section = (name: string) => d.sections.find((row) => row.section === name) ?? null;
  const header = headerOf(d.snapshots);
  const groups = infoGroups(d.snapshots);
  const detailGroups = groups.filter((group) => !isRelated(group) && !isProjectInfo(group) && !isPayment(group));
  const relatedRows = groups.filter(isRelated).flatMap(relatedRecordRows);
  const projectInfo = groups.filter(isProjectInfo);
  const payments = groups.filter(isPayment);
  const workflows = currentRows(d.workflows);
  const tasks = currentRows(d.tasks);
  const inspections = tasks.filter((task) => str(task.workflow_portal_id) === "Inspections");
  const processing = tasks.filter((task) => str(task.workflow_portal_id) !== "Inspections");
  const stages = workflows.filter((row) => str(row.name) && str(row.name) !== "Inspections");
  const extraStages = [...new Set(processing.map((task) => str(task.workflow_portal_id)).filter(Boolean))]
    .filter((name) => !stages.some((row) => str(row.name) === name));
  const folders = currentRows(d.folders);
  const documents = currentRows(d.documents);
  const eplanFolderIds = eplanIds(folders);
  const eplanFolders = folders.filter(isEplanFolder);
  const attachmentFolders = folders.filter((folder) => !isEplanFolder(folder));
  const eplanDocs = documents.filter((doc) => isEplanDoc(doc, eplanFolderIds));
  const attachmentDocs = documents.filter((doc) => !isEplanDoc(doc, eplanFolderIds));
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

      <div className="flex flex-wrap items-center gap-1 border-b bg-card px-2 py-1" data-arlington-nav>
        <details className="relative">
          <summary className="cursor-pointer list-none px-3 py-1.5 text-sm font-medium">Record Info</summary>
          <div className="absolute z-10 mt-1 min-w-44 border bg-card py-1 shadow-sm">
            {RECORD_INFO.map(([id, label]) => (
              <button key={id} type="button" className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted" onClick={() => setPanel(id)}>
                {label}
              </button>
            ))}
          </div>
        </details>
        <button type="button" className="px-3 py-1.5 text-sm" onClick={() => setPanel("payments")}>Payments</button>
        <button type="button" className="px-3 py-1.5 text-sm" onClick={() => setPanel("plan_review")}>Plan Review</button>
        <span className="mx-1 text-border">|</span>
        <button type="button" className="px-2 py-1.5 text-xs text-muted-foreground" onClick={() => setPanel("history")}>History</button>
        {isAdmin ? <button type="button" className="px-2 py-1.5 text-xs text-muted-foreground" onClick={() => setPanel("diagnostics")}>Diagnostics</button> : null}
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
            <Field label="Module:" value={str(header.module)} />
            {detailGroups.map((group) => (
              <div key={groupTitle(group)} className="space-y-1">
                {groupTitle(group) && groupTitle(group) !== "Record Details" ? <h3 className="text-sm font-semibold">{groupTitle(group)}</h3> : null}
                {Array.isArray(group.fields) ? (group.fields as Row[]).filter(keepDetailField).map((field) => (
                  <Field key={str(field.label)} label={`${str(field.label)}:`} value={str(field.value)} />
                )) : null}
              </div>
            ))}
            {!detailGroups.length && !str(p.address) ? <p className="text-sm text-muted-foreground">No record details were captured.</p> : null}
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
            {!stages.length && !extraStages.length ? <p className="px-3 py-3 text-sm text-muted-foreground">{section("workflows")?.status === "ok" && Number(section("workflows")?.item_count) === 0 ? "The portal listed no processing-status stages." : "Processing status was not captured."}</p> : null}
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
            ) : relatedConfirmedEmpty(groups)
              ? <p className="text-sm text-muted-foreground">The portal listed no related records.</p>
              : <p className="text-sm text-muted-foreground">Related records were not confirmed on this capture.</p>}
          </div>
        </section>
      ) : null}

      {panel === "attachments" ? (
        <section className="border bg-card">
          <Bar>Attachments</Bar>
          <div className="px-3 py-3">
            <FilesSectionView folders={attachmentFolders} documents={attachmentDocs} state={section("files")} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} />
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
            )) : <p className="text-sm text-muted-foreground">No inspections were captured.</p>}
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
            )) : (
              <p>The portal Payments tab is a live fee page. This capture does not include a fee ledger, so no amounts are shown.</p>
            )}
          </div>
        </section>
      ) : null}

      {panel === "plan_review" ? (
        <section className="space-y-4 border bg-card">
          <Bar>Plan Review</Bar>
          <div className="space-y-4 px-3 py-3">
            {projectInfo.map((group) => (
              <div key={groupTitle(group)} className="space-y-1">
                <h3 className="text-sm font-semibold">{groupTitle(group)}</h3>
                {Array.isArray(group.fields) ? (group.fields as Row[]).map((field) => (
                  <Field key={str(field.label)} label={`${str(field.label)}:`} value={str(field.value)} />
                )) : null}
              </div>
            ))}
            <FilesSectionView folders={eplanFolders} documents={eplanDocs} state={section("files")} onViewDocument={onViewDocument} busyDocumentId={busyDocumentId} />
            <h3 className="text-sm font-semibold">Review Comments ({currentRows(d.comments).length})</h3>
            <ReviewsSectionView comments={d.comments} responses={d.responses} state={section("reviews")} />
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
