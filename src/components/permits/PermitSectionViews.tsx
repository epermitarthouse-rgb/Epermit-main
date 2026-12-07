import React, { type ReactNode } from "react";
import { AlertBanner, StatusPill, type StatusTone } from "@/components/design/ProductPrimitives";
import { SimpleTable, SourcesView, formatPortalDate, formatTimestamp } from "@/components/permits/PermitRepositoryViews";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { currentRows, sectionLabel, type PermitDetail, type ReportExportPaths } from "@/lib/centralPermits";
import { reportExportTarget } from "@/lib/permitObjectOpen";
import {
  sectionSources,
  EXTRACTION_STATUS_LABEL,
  INFO_FIELD_LABELS,
  PERMIT_SECTIONS,
  classifySectionState,
  dcProjectPageUrl,
  formatInfoFieldValue,
  formatPortalValue,
  latestSnapshot,
  readPortalFields,
  sectionStateMap,
  snapshotsFor,
  statusSubWorkflows,
  type ExtractionStatus,
  type PermitSection,
} from "@/lib/permitSections";
import { reportPortalLimit } from "@/lib/permitRefreshStatus";
import {
  documentCopyLabel,
  documentCopyState,
  reportContentLabel,
  reportParameterNames,
  buildFolderTree,
  folderStoredCounts,
  documentViewState,
  groupReviews,
  isUnresolved,
  reportContentState,
  reportTable,
  type FileGroup,
  type FolderNode,
} from "@/lib/permitQueue";

/**
 * Permit Queue section views (D-064). Read-only: nothing here changes portal state. Diagnostics
 * (hashes, snapshot and job ids, source routes, portal ids) render only in PermitDiagnosticsView,
 * which the page shows to platform admins. Personal-name columns are never rendered.
 */

type Row = Record<string, unknown>;

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const dash = (v: unknown): string => str(v) || "—";
const yesNo = (v: unknown): string => (v === true ? "Yes" : v === false ? "No" : "—");

const STATUS_TONE: Record<ExtractionStatus, StatusTone> = {
  ok: "good",
  partial: "warn",
  absent: "default",
  inaccessible: "bad",
  not_captured: "warn",
};

export function ExtractionStatusPill({ status }: { status: ExtractionStatus }) {
  return <StatusPill tone={STATUS_TONE[status]}>{EXTRACTION_STATUS_LABEL[status]}</StatusPill>;
}

function Muted({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>;
}

function FieldList({ fields }: { fields: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
      {fields.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-4 border-b border-border/40 py-1">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="break-words text-right">{v === "" || v === null || v === undefined ? "—" : v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One county info row per line: label in a column, value wrapping beside it. */
function InfoFieldList({ fields }: { fields: Array<[string, string]> }) {
  return (
    <dl className="divide-y divide-border/40 rounded-lg border border-border/60 text-sm">
      {fields.map(([label, value]) => (
        <div key={label} className="grid gap-1 px-3 py-2 sm:grid-cols-[minmax(9rem,14rem)_1fr] sm:items-baseline sm:gap-6">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words">
            {(value ? value.split("\n") : ["—"]).map((line) => (
              <span key={line} className="block">{line}</span>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Mono({ children }: { children: React.ReactNode }) {
  return <span className="break-all font-mono text-xs">{children}</span>;
}

function formatBytes(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Capture status and time for one section, without diagnostics. */
export function SectionStatusLine({ state }: { state: Row | null }) {
  const cls = classifySectionState(state);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-section-status>
      <ExtractionStatusPill status={cls.status} />
      {state?.last_ok_at ? <span>Last captured {formatTimestamp(state.last_ok_at)}</span> : null}
    </div>
  );
}

function noDataMessage(state: Row | null, what: string): string {
  const cls = classifySectionState(state);
  if (cls.status === "absent") return `The portal does not offer ${what} for this permit.`;
  if (cls.status === "inaccessible") return `${what} could not be read from the portal (${cls.reason}).`;
  if (cls.status === "not_captured") return `${what} were not captured.`;
  return `The portal listed no ${what}.`;
}

// ---- Tasks ------------------------------------------------------------------

const TASK_COLUMNS: Array<[string, (r: Row) => ReactNode]> = [
  ["Task", (r) => dash(r.name)],
  ["Group", (r) => dash(r.group_name)],
  ["Status", (r) => dash(r.status)],
  ["Accepted", (r) => yesNo(r.accepted)],
  ["Assigned to this account", (r) => yesNo(r.assigned_to_current_account)],
  ["Started", (r) => formatPortalDate(r.started_at)],
  ["Due", (r) => formatPortalDate(r.due_at)],
  ["Completed", (r) => formatPortalDate(r.completed_at)],
];

export function TasksSectionView({ tasks, state, grouped = false }: { tasks: Row[]; state: Row | null; snapshots?: Row[]; grouped?: boolean }) {
  const visible = currentRows(tasks);
  if (grouped) {
    const byStage = new Map<string, Row[]>();
    for (const task of visible) {
      const stage = str(task.workflow_portal_id) || "Processing Status";
      byStage.set(stage, [...(byStage.get(stage) ?? []), task]);
    }
    const inspections = byStage.get("Inspections") ?? [];
    const stages = [...byStage.entries()].filter(([stage]) => stage !== "Inspections");
    return (
      <div className="space-y-4">
        <SectionStatusLine state={state} />
        <h4 className="text-sm font-medium">Processing Status</h4>
        {stages.map(([stage, rows]) => (
          <div key={stage} className="space-y-2">
            <h5 className="text-sm font-medium">{stage}</h5>
            <SimpleTable empty="" rows={rows} columns={TASK_COLUMNS} />
          </div>
        ))}
        {stages.length ? null : <Muted>The portal listed no processing-status history.</Muted>}
        <h4 className="text-sm font-medium">Inspections</h4>
        {inspections.length ? <SimpleTable empty="" rows={inspections} columns={TASK_COLUMNS} /> : <Muted>The portal listed no inspections.</Muted>}
        {tasks.length > visible.length ? <p className="text-xs text-muted-foreground">{tasks.length - visible.length} earlier task rows are no longer listed on the portal (kept as history).</p> : null}
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <SectionStatusLine state={state} />
      {visible.length ? (
        <SimpleTable
          empty=""
          rows={visible}
          columns={TASK_COLUMNS}
        />
      ) : (
        <Muted>{noDataMessage(state, "open tasks")}</Muted>
      )}
      {tasks.length > visible.length ? <p className="text-xs text-muted-foreground">{tasks.length - visible.length} earlier task rows are no longer listed on the portal (kept as history).</p> : null}
    </div>
  );
}

// ---- Files ------------------------------------------------------------------

/** `adapterKey` (the permit's portal) lets the copy column word a queued or portal-limited file correctly. */
export function FileViewAction({ doc, onView, busy, adapterKey }: { doc: Row; onView?: (doc: Row) => void; busy?: boolean; adapterKey?: string }) {
  const state = documentCopyState(doc, adapterKey);
  if (state === "viewable" && onView) {
    return (
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onView(doc)} data-file-view>
        {busy ? "Opening…" : "View"}
      </Button>
    );
  }
  return <span className="text-xs text-muted-foreground" data-file-state={state}>{documentCopyLabel(doc, adapterKey)}</span>;
}

function versionLabel(v: unknown): string {
  return str(v) ? `v${str(v)}` : "—";
}

function FileGroupRows({ group, onView, busyId, adapterKey }: { group: FileGroup; onView?: (doc: Row) => void; busyId?: string | null; adapterKey?: string }) {
  const d = group.latest;
  const earlier = group.versions.slice(1);
  return (
    <tr className="border-b border-border/40 align-top" data-file-row>
      <td className="py-2 pr-3">
        <span className="break-all">{dash(d.file_name)}</span>
        {earlier.length ? (
          <details className="mt-1 text-xs text-muted-foreground">
            <summary className="cursor-pointer">Earlier versions ({earlier.length})</summary>
            <ul className="mt-1 space-y-1">
              {earlier.map((v) => (
                <li key={str(v.id)} className="flex flex-wrap items-center gap-2" data-file-version>
                  <span>{versionLabel(v.version)}</span>
                  <span>{dash(v.file_status)}</span>
                  <span>{formatPortalDate(v.uploaded_at)}</span>
                  <FileViewAction doc={v} onView={onView} busy={busyId === str(v.id)} adapterKey={adapterKey} />
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </td>
      <td className="py-2 pr-3">{versionLabel(d.version)}</td>
      <td className="py-2 pr-3">{dash(d.file_status)}</td>
      <td className="py-2 pr-3 whitespace-nowrap">{formatBytes(d.size_bytes)}</td>
      <td className="py-2 pr-3">{dash(d.page_count)}</td>
      <td className="py-2 pr-3 whitespace-nowrap">{formatPortalDate(d.uploaded_at)}</td>
      <td className="py-2">
        <FileViewAction doc={d} onView={onView} busy={busyId === str(d.id)} adapterKey={adapterKey} />
      </td>
    </tr>
  );
}

function FileTable({ files, onView, busyId, adapterKey }: { files: FileGroup[]; onView?: (doc: Row) => void; busyId?: string | null; adapterKey?: string }) {
  if (!files.length) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border/60 text-left text-xs text-muted-foreground">
            <th className="py-1 pr-3 font-medium">File</th>
            <th className="py-1 pr-3 font-medium">Version</th>
            <th className="py-1 pr-3 font-medium">Status</th>
            <th className="py-1 pr-3 font-medium">Size</th>
            <th className="py-1 pr-3 font-medium">Pages</th>
            <th className="py-1 pr-3 font-medium">Uploaded</th>
            <th className="py-1 font-medium">Copy</th>
          </tr>
        </thead>
        <tbody>
          {files.map((g) => <FileGroupRows key={g.key} group={g} onView={onView} busyId={busyId} adapterKey={adapterKey} />)}
        </tbody>
      </table>
    </div>
  );
}

function viewOnlyFolderLabel(node: FolderNode): string {
  const { stored, listed } = folderStoredCounts(node);
  return `View-only on portal · ${stored} of ${listed} stored`;
}

function FolderTreeNode({ node, depth, onView, busyId, adapterKey }: { node: FolderNode; depth: number; onView?: (doc: Row) => void; busyId?: string | null; adapterKey?: string }) {
  const f = node.folder;
  return (
    <details open={depth === 0 && node.totalFiles > 0 && node.totalFiles <= 25} className="rounded-md border border-border/50" data-folder={str(f.name)}>
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 text-sm">
        <span className="font-medium">{dash(f.name)}</span>
        <span className="text-xs text-muted-foreground">
          {node.totalFiles} file{node.totalFiles === 1 ? "" : "s"}
          {f.files_count !== null && f.files_count !== undefined ? ` · portal lists ${str(f.files_count)}` : ""}
        </span>
        {f.download_permitted === false ? <StatusPill tone="default">{viewOnlyFolderLabel(node)}</StatusPill> : null}
      </summary>
      <div className="space-y-2 px-3 pb-3">
        <FileTable files={node.files} onView={onView} busyId={busyId} adapterKey={adapterKey} />
        {node.children.map((c) => <FolderTreeNode key={str(c.folder.id) || str(c.folder.portal_folder_id)} node={c} depth={depth + 1} onView={onView} busyId={busyId} adapterKey={adapterKey} />)}
      </div>
    </details>
  );
}

export function FilesSectionView({
  folders,
  documents,
  state,
  onViewDocument,
  busyDocumentId,
  adapterKey,
  keepSameNameFiles,
}: {
  folders: Row[];
  documents: Row[];
  state: Row | null;
  snapshots?: Row[];
  onViewDocument?: (doc: Row) => void;
  busyDocumentId?: string | null;
  /** The permit's portal adapter; omit for the generic file wording. */
  adapterKey?: string;
  /** Rows with one name and one version in one folder are separate files (Arlington), not versions of one. */
  keepSameNameFiles?: boolean;
}) {
  const visibleDocs = currentRows(documents);
  const { roots, unfiled } = buildFolderTree(currentRows(folders), visibleDocs, { keepSameVersion: keepSameNameFiles });
  const stored = visibleDocs.filter((d) => documentViewState(d) === "viewable").length;
  return (
    <div className="space-y-4">
      <SectionStatusLine state={state} />
      <AlertBanner
        tone="default"
        title={stored ? `${stored} of ${visibleDocs.length} files can be opened` : "No file copies are stored yet"}
        detail={
          stored
            ? "Only files with a stored copy open. Other files show their portal details."
            : "Folders and file details are shown as listed on the portal. A file opens here only after its copy has been captured."
        }
      />
      {!roots.length && !unfiled.length ? <Muted>{noDataMessage(state, "files")}</Muted> : null}
      <div className="space-y-2">
        {roots.map((n) => <FolderTreeNode key={str(n.folder.id) || str(n.folder.portal_folder_id)} node={n} depth={0} onView={onViewDocument} busyId={busyDocumentId} adapterKey={adapterKey} />)}
      </div>
      {unfiled.length ? (
        <div className="space-y-2">
          <h4 className="text-sm font-medium">Files without a listed folder ({unfiled.length})</h4>
          <FileTable files={unfiled} onView={onViewDocument} busyId={busyDocumentId} adapterKey={adapterKey} />
        </div>
      ) : null}
    </div>
  );
}

// ---- Status (permit status, workflows, review steps) --------------------------

function statusOwner(payload: Row | null, permit: Row, snapshots: Row[]): string {
  const fromStatus = str(payload?.Owner);
  if (fromStatus) return fromStatus;
  const info = (latestSnapshot(snapshots, "info")?.payload ?? null) as Row | null;
  const portal = readPortalFields(info).find((row) => /^(project )?owner$/i.test(row.label));
  return str(portal?.value) || str(info?.ownerOrg) || str(permit.owner_org);
}

export function StatusSectionView({ permit, state, snapshots }: { permit: Row; state: Row | null; snapshots: Row[] }) {
  const snap = latestSnapshot(snapshots, "status");
  const payload = (snap?.payload ?? null) as Row | null;
  const summary = (permit.summary ?? {}) as Row;
  const byGroup = (Array.isArray(summary.unresolved_by_group) ? summary.unresolved_by_group : []) as Row[];
  const owner = statusOwner(payload, permit, snapshots);
  const header = payload && typeof payload.header === "object" && payload.header ? (payload.header as Row) : null;
  if (header) {
    return (
      <div className="space-y-4">
        <SectionStatusLine state={state} />
        <InfoFieldList
          fields={[
            ["Record status", dash(header.statusRaw) || dash(permit.status_raw)],
            ["Expiration", dash(header.expirationRaw) || formatTimestamp(permit.project_end_date)],
            ["Review type", dash(header.reviewType) || dash(permit.review_type)],
            ["Module", dash(header.module)],
            ["Unresolved comments", dash(permit.unresolved_comments)],
          ]}
        />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <SectionStatusLine state={state} />
      {payload ? (
        <>
          <InfoFieldList
            fields={[
              ["Owner", owner || "—"],
              ["Project status", dash(payload.ProjectStatus)],
              ["Review type", dash(payload.ReviewType)],
              ["Calendar type", dash(payload.CalendarType)],
              ["Time elapsed", formatPortalValue(payload.TimeElapsed) || "—"],
              ["Total number of files", dash(payload.TotalNumberOfFiles)],
              ["Uncompleted tasks", dash(payload.UncompleteTaskCount)],
              ["Prescreen status", Array.isArray(payload.PrescreenStatus) && payload.PrescreenStatus.length ? formatPortalValue(payload.PrescreenStatus) : "—"],
              ["Unresolved comments", dash(permit.unresolved_comments)],
            ]}
          />
          {byGroup.length ? (
            <SimpleTable
              empty=""
              rows={byGroup}
              columns={[
                ["Department", (r) => dash(r.group)],
                ["Unresolved", (r) => dash(r.unresolved)],
              ]}
            />
          ) : null}
        </>
      ) : (
        <Muted>{noDataMessage(state, "status data")}</Muted>
      )}
    </div>
  );
}

/** `part`: the Permit Queue shows the workflows table on Tasks (as the portal does) and the review steps on Status. */
export function WorkflowsSectionView({
  workflows,
  state,
  snapshots,
  part = "all",
  heading,
}: {
  workflows: Row[];
  state: Row | null;
  snapshots: Row[];
  part?: "all" | "workflows" | "steps";
  heading?: string;
}) {
  const visible = currentRows(workflows);
  const steps = statusSubWorkflows(latestSnapshot(snapshots, "status")?.payload);
  return (
    <div className="space-y-4">
      {part !== "steps" ? (
      <div className="space-y-2">
        <h4 className="text-sm font-medium">{heading || "Workflows"}</h4>
        <SectionStatusLine state={state} />
        {visible.length ? (
          <SimpleTable
            empty=""
            rows={visible}
            columns={[
              ["Workflow", (r) => dash(r.name)],
              ["Subtype", (r) => dash(r.subtype)],
              ["State", (r) => dash(r.state)],
              ["Current activity", (r) => dash(r.current_activity)],
              ["Coordinator group", (r) => dash(r.coordinator_group)],
              ["Version", (r) => [str(r.version_num), str(r.version_title)].filter(Boolean).join(" · ") || "—"],
              ["Started", (r) => formatPortalDate(r.started_at)],
              ["Updated", (r) => formatPortalDate(r.portal_updated_at)],
              ["Completed", (r) => formatPortalDate(r.completed_at)],
            ]}
          />
        ) : (
          <Muted>{noDataMessage(state, "workflows")}</Muted>
        )}
      </div>
      ) : null}
      {part !== "workflows" ? (
      <div className="space-y-2">
        <h4 className="text-sm font-medium">Review steps</h4>
        {steps.length ? (
          <SimpleTable
            empty=""
            rows={steps}
            columns={[
              ["Step", (r) => dash(r.SubWorkflow)],
              ["Status", (r) => dash(r.StatusName)],
              ["Unresolved comments", (r) => dash(r.UnresolvedComments)],
              ["By department", (r) => {
                const g = Array.isArray(r.UnresolvedByGroup) ? (r.UnresolvedByGroup as Row[]) : [];
                return g.length ? g.map((x) => `${str(x.GroupName)}: ${str(x.UnresolvedComments ?? 0)}`).join(", ") : "—";
              }],
              ["Open tasks", (r) => {
                const t = Array.isArray(r.UncompletedTasks) ? (r.UncompletedTasks as Row[]) : [];
                return t.length ? t.map((x) => [str(x.TaskName), str(x.GroupName)].filter(Boolean).join(" · ")).join("; ") : "—";
              }],
              ["Applicant time", (r) => formatPortalValue(r.ApplicationDuration) || "—"],
              ["Jurisdiction time", (r) => formatPortalValue(r.JurisdictionDuration) || "—"],
              ["Total time", (r) => formatPortalValue(r.TotalDuration) || "—"],
            ]}
          />
        ) : (
          <p className="text-sm text-muted-foreground">No review steps in the status capture.</p>
        )}
      </div>
      ) : null}
    </div>
  );
}

// ---- Info -------------------------------------------------------------------

export function InfoSectionView({ permit, state, snapshots }: { permit: Row; state: Row | null; snapshots: Row[] }) {
  const snap = latestSnapshot(snapshots, "info");
  const payload = (snap?.payload ?? null) as Row | null;
  const portalFields = readPortalFields(payload);
  const groups = Array.isArray(payload?.groups) ? (payload.groups as Row[]) : [];
  if (groups.length) {
    return (
      <div className="space-y-4">
        <SectionStatusLine state={state} />
        {groups.map((group) => {
          const title = str(group.title) || "Details";
          const fields = Array.isArray(group.fields)
            ? (group.fields as Row[]).map((row) => [str(row.label), formatInfoFieldValue(str(row.label), row.value)] as [string, string]).filter((row) => row[0])
            : [];
          const rows = Array.isArray(group.rows) ? (group.rows as Row[]) : null;
          return (
            <section key={title} className="space-y-2">
              <h4 className="text-sm font-medium">{title}</h4>
              {fields.length ? <InfoFieldList fields={fields} /> : null}
              {rows ? (
                rows.length ? (
                  <SimpleTable
                    empty=""
                    rows={rows}
                    columns={[
                      ["Permit", (r) => dash(r.permitNumber)],
                      ["Type", (r) => dash(r.recordType)],
                      ["Module", (r) => dash(r.module)],
                      ["Status", (r) => dash(r.statusRaw)],
                      ["Date", (r) => dash(r.dateRaw)],
                    ]}
                  />
                ) : (
                  <Muted>{`The portal listed no ${title.toLowerCase()}.`}</Muted>
                )
              ) : null}
              {!fields.length && !rows ? <Muted>The portal listed no fields in this section.</Muted> : null}
            </section>
          );
        })}
      </div>
    );
  }
  const known = new Set([...INFO_FIELD_LABELS.map(([k]) => k), "portalFields"]);
  const extra = payload ? Object.keys(payload).filter((k) => !known.has(k)).sort() : [];
  const fields: Array<[string, string]> = portalFields.length
    ? portalFields.map((row) => [row.label, formatInfoFieldValue(row.label, row.value)])
    : [
        ["Permit number", dash(permit.permit_number)],
        ...INFO_FIELD_LABELS.map(([k, label]) => [label, formatPortalValue(payload?.[k])] as [string, string]),
        ...extra.map((k) => [k, formatPortalValue(payload?.[k])] as [string, string]),
      ];
  return (
    <div className="space-y-4">
      <SectionStatusLine state={state} />
      {payload ? (
        <InfoFieldList fields={fields} />
      ) : (
        <Muted>{noDataMessage(state, "project info fields")}</Muted>
      )}
    </div>
  );
}

// ---- Reports ----------------------------------------------------------------

/** What the Reports tab needs from the page to open exports and show the structured rows. */
export interface ReportsActions {
  /** Stored exports by latest content id; null while they are still being read. */
  exports: Record<string, ReportExportPaths> | null;
  /** Set when the stored exports could not be read. */
  exportsError?: string | null;
  /** Opens a stored object in a new tab (the page's open helper). */
  onOpenFile: (path: string) => void;
  /** Path currently being opened, to disable its button. */
  busyKey?: string | null;
  /** The structured-rows viewer for one report; shown directly under its row. */
  renderDetails: (report: Row) => React.ReactNode;
}

/**
 * The per-row controls on the Reports tab. View opens the report's PDF (or its Excel export when
 * there is no PDF) in a new tab; it is offered only when an export is stored. Details expands the
 * structured rows under the row. No hooks here: the expanded state lives in ReportsSectionView.
 */
export function ReportRowActions({
  report,
  actions,
  expanded,
  onToggleDetails,
  viewerErrorReportKeys,
}: {
  report: Row;
  actions: ReportsActions;
  expanded: boolean;
  onToggleDetails: () => void;
  viewerErrorReportKeys?: ReadonlySet<string>;
}) {
  const contentId = str(report.latest_content_id);
  const target = actions.exports && contentId ? reportExportTarget(actions.exports[contentId]) : null;
  const needsParameters = reportContentState(report) === "failed" && reportParameterNames(report.content_error) !== null;
  const portalUnavailable = reportContentState(report) === "failed" && !needsParameters && reportPortalLimit(report, viewerErrorReportKeys) !== null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {target ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={actions.busyKey === target.path}
          onClick={() => actions.onOpenFile(target.path)}
          title={target.kind === "excel" ? "No PDF is stored; opens the Excel export" : undefined}
          data-report-view
          data-report-export={target.kind}
        >
          {actions.busyKey === target.path ? "Opening…" : "View"}
        </Button>
      ) : needsParameters ? (
        <span className="text-xs text-muted-foreground" data-report-parameters>Not imported</span>
      ) : portalUnavailable ? (
        <span className="text-xs text-muted-foreground" data-report-portal-unavailable>Not available on portal</span>
      ) : !contentId || actions.exports ? (
        <span className="text-xs text-muted-foreground" data-report-no-file>No file stored</span>
      ) : actions.exportsError ? (
        <span className="text-xs text-muted-foreground" data-report-file-unknown>File status unavailable</span>
      ) : (
        <span className="text-xs text-muted-foreground" data-report-file-loading>Checking…</span>
      )}
      {contentId ? (
        <Button
          type="button"
          size="sm"
          variant={expanded ? "secondary" : "ghost"}
          aria-expanded={expanded}
          onClick={onToggleDetails}
          data-report-details-toggle
        >
          {expanded ? "Hide details" : "Details"}
        </Button>
      ) : null}
    </div>
  );
}

/** The expanded structured-rows row; scrolls itself into view when it appears. */
function ReportDetailsRow({ colSpan, children }: { colSpan: number; children: React.ReactNode }) {
  const ref = React.useRef<HTMLTableRowElement | null>(null);
  React.useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);
  return (
    <TableRow ref={ref} data-report-details-row>
      <TableCell colSpan={colSpan} className="bg-muted/20 p-3">{children}</TableCell>
    </TableRow>
  );
}

const REPORT_COLUMNS = ["Report", "Category", "Content", "Captured", ""] as const;

export function ReportsSectionView({
  reports,
  state,
  actions,
  defaultExpandedKey = null,
  viewerErrorReportKeys,
}: {
  reports: Row[];
  state: Row | null;
  snapshots?: Row[];
  actions?: ReportsActions;
  defaultExpandedKey?: string | null;
  /** report_keys whose stored rendering is the report server's own error page (confirmed from stored content). */
  viewerErrorReportKeys?: ReadonlySet<string>;
}) {
  const [expandedKey, setExpandedKey] = React.useState<string | null>(defaultExpandedKey);
  const visible = currentRows(reports);
  const captured = visible.filter((r) => reportContentState(r) === "captured").length;
  const anyExport = !!actions?.exports && Object.values(actions.exports).some((e) => reportExportTarget(e));
  return (
    <div className="space-y-4">
      <SectionStatusLine state={state} />
      {!captured && !anyExport && visible.length ? (
        <AlertBanner
          tone="default"
          title="Report contents have not been captured yet"
          detail="These are the reports the portal offers for this permit. A report opens here only after its content has been captured."
        />
      ) : null}
      {actions?.exportsError ? (
        <AlertBanner tone="bad" title="Could not check which report files are stored" detail="Reload the page to try again." />
      ) : null}
      {!visible.length ? (
        <Muted>{noDataMessage(state, "reports")}</Muted>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>{REPORT_COLUMNS.map((h, i) => <TableHead key={i}>{h}</TableHead>)}</TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((r, i) => {
                const key = str(r.report_key) || str(r.id) || String(i);
                const open = !!actions && expandedKey === key && !!str(r.latest_content_id);
                const s = reportContentState(r);
                return (
                  <React.Fragment key={str(r.id) || i}>
                    <TableRow data-report-row={key}>
                      <TableCell className="align-top text-sm">{dash(r.name)}</TableCell>
                      <TableCell className="align-top text-sm">{dash(r.category)}</TableCell>
                      <TableCell className="align-top text-sm"><span data-report-state={s}>{reportContentLabel(r, viewerErrorReportKeys)}</span></TableCell>
                      <TableCell className="align-top text-sm">{formatTimestamp(r.content_captured_at)}</TableCell>
                      <TableCell className="align-top text-sm">
                        {actions ? (
                          <ReportRowActions report={r} actions={actions} expanded={open} viewerErrorReportKeys={viewerErrorReportKeys} onToggleDetails={() => setExpandedKey((cur) => (cur === key ? null : key))} />
                        ) : null}
                      </TableCell>
                    </TableRow>
                    {open && actions ? <ReportDetailsRow colSpan={REPORT_COLUMNS.length}>{actions.renderDetails(r)}</ReportDetailsRow> : null}
                  </React.Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

/** One captured report version: export files (signed URL on demand), structured rows, then text. */
export function ReportContentBody({
  report,
  content,
  versions = [],
  onOpenFile,
}: {
  report: Row;
  content: Row | null;
  versions?: Row[];
  onOpenFile?: (path: string) => void;
}) {
  if (!content) {
    return <Muted>The content of this report is not available.</Muted>;
  }
  const table = reportTable(content.structured_rows);
  const pdf = str(content.pdf_storage_path);
  const excel = str(content.excel_storage_path);
  return (
    <div className="space-y-3 rounded-lg border border-border/60 p-4" data-report-content>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-medium">{dash(report.name)}</p>
          <p className="text-xs text-muted-foreground">
            Version {dash(content.version)} · captured {formatTimestamp(content.captured_at)}
            {versions.length > 1 ? ` · ${versions.length} versions stored` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {pdf && onOpenFile ? <Button type="button" size="sm" variant="outline" onClick={() => onOpenFile(pdf)}>Open PDF</Button> : null}
          {excel && onOpenFile ? <Button type="button" size="sm" variant="outline" onClick={() => onOpenFile(excel)}>Open Excel</Button> : null}
        </div>
      </div>
      {table.columns.length ? (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-border/60 text-left text-muted-foreground">
                {table.columns.map((c, i) => <th key={`${c}-${i}`} className="py-1 pr-3 font-medium">{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {table.body.map((r, i) => (
                <tr key={i} className="border-b border-border/30 align-top">
                  {r.map((cell, j) => <td key={j} className="whitespace-pre-wrap py-1 pr-3">{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {str(content.text_content) ? (
        <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-3 text-xs">{str(content.text_content)}</pre>
      ) : null}
      {!table.columns.length && !str(content.text_content) && !pdf && !excel ? <Muted>This report version has no readable content.</Muted> : null}
    </div>
  );
}

// ---- Reviews ----------------------------------------------------------------

export function ReviewsSectionView({ comments, responses, state }: { comments: Row[]; responses: Row[]; state: Row | null; snapshots?: Row[] }) {
  const visible = currentRows(comments);
  const groups = groupReviews(visible, currentRows(responses));
  return (
    <div className="space-y-4">
      <SectionStatusLine state={state} />
      {!visible.length ? <Muted>{noDataMessage(state, "review comments")}</Muted> : null}
      {groups.map((g) => (
        <section key={g.cycle} className="space-y-3" data-review-cycle={g.cycle}>
          <h4 className="text-sm font-semibold">
            Review cycle {g.cycle} · {g.total} comment{g.total === 1 ? "" : "s"} · {g.unresolved} unresolved
          </h4>
          {g.departments.map((d) => (
            <div key={d.department} className="space-y-2 rounded-lg border border-border/50 p-3" data-review-department={d.department}>
              <p className="text-sm font-medium">
                {d.department} <span className="text-xs font-normal text-muted-foreground">· {d.cards.length} comment{d.cards.length === 1 ? "" : "s"}{d.unresolved ? ` · ${d.unresolved} unresolved` : ""}</span>
              </p>
              <ol className="space-y-3">
                {d.cards.map(({ comment: c, thread }) => (
                  <li key={str(c.id)} className="rounded-md border border-border/60 bg-background p-3" data-review-comment>
                    <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-mono">{c.ref_number != null && str(c.ref_number) ? `Ref #${str(c.ref_number)}` : str(c.portal_comment_key) || str(c.comment_type) || "Ref #?"}</span>
                      {c.status ? <StatusPill tone={isUnresolved(c.status) ? "warn" : "default"}>{str(c.status)}</StatusPill> : null}
                      {c.comment_type ? <span>{str(c.comment_type)}</span> : null}
                      {c.reviewer_role ? <span>{str(c.reviewer_role)}</span> : null}
                      <span>{formatPortalDate(c.reviewed_at)}</span>
                      {c.response_required === true ? <span>Response required</span> : null}
                      {c.file_name ? <span>File: {str(c.file_name)}</span> : null}
                    </div>
                    <p className="whitespace-pre-wrap text-sm">{str(c.body)}</p>
                    {thread.length ? (
                      <div className="mt-3 space-y-2">
                        <p className="text-xs font-medium text-muted-foreground">Discussion ({thread.length})</p>
                        {thread.map((r) => (
                          <div key={str(r.id)} className="border-l-2 border-primary/40 pl-3 text-sm" data-review-response>
                            <p className="text-xs text-muted-foreground">
                              #{str(r.seq)}{r.responder_role ? ` · ${str(r.responder_role)}` : ""} · {formatTimestamp(r.responded_at)}
                            </p>
                            <p className="whitespace-pre-wrap">{str(r.body)}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

// ---- Diagnostics (platform admins only) ----------------------------------------

/** Extraction status, where the data came from, which job wrote it, and when. */
export function SectionProvenance({ section, state, snapshots, adapterKey }: { section: PermitSection; state: Row | null; snapshots: Row[]; adapterKey?: string }) {
  const cls = classifySectionState(state);
  const snaps = snapshotsFor(snapshots, section);
  const latest = snaps[0] ?? null;
  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-muted/30 p-3" data-section-provenance={section}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{sectionLabel(section)}</span>
        <ExtractionStatusPill status={cls.status} />
        <span className="text-muted-foreground">{cls.reason}</span>
      </div>
      <FieldList
        fields={[
          ["Stored status", dash(state?.status)],
          ["Source kind", dash(state?.source_kind ?? latest?.source_kind)],
          ["Source route", <span className="text-xs">{sectionSources(adapterKey)[section].join(" · ")}</span>],
          ["Job (run) id", latest?.run_id ? <Mono>{str(latest.run_id)}</Mono> : "—"],
          ["Captured at", formatTimestamp(latest?.captured_at)],
          ["Snapshot id", latest ? <Mono>{str(latest.id)}</Mono> : "—"],
          ["Snapshots stored", String(snaps.length)],
          ["Snapshot size", latest?.payload_bytes ? `${Number(latest.payload_bytes).toLocaleString()} bytes` : "—"],
          ["Last attempt", formatTimestamp(state?.last_attempt_at)],
          ["Last success", formatTimestamp(state?.last_ok_at)],
          ["Item count", dash(state?.item_count)],
          ["Content hash", state?.content_hash ? <Mono>{str(state.content_hash).slice(0, 16)}…</Mono> : "—"],
          ["Last error", dash(state?.last_error)],
          ["Consecutive failures", dash(state?.consecutive_failures)],
        ]}
      />
    </div>
  );
}

/** One row per section: the seven-section completeness view for a permit. */
export function ExtractionOverview({ states, snapshots }: { states: Row[]; snapshots: Row[] }) {
  const byName = sectionStateMap(states);
  const rows = PERMIT_SECTIONS.map((s) => ({ section: s, state: byName.get(s) ?? null, latest: latestSnapshot(snapshots, s) }));
  return (
    <SimpleTable
      empty="No sections."
      rows={rows as unknown as Row[]}
      columns={[
        ["Section", (r) => sectionLabel(str(r.section))],
        ["Extraction", (r) => <ExtractionStatusPill status={classifySectionState(r.state as Row | null).status} />],
        ["Items", (r) => dash((r.state as Row | null)?.item_count)],
        ["Source", (r) => dash((r.state as Row | null)?.source_kind)],
        ["Captured at", (r) => formatTimestamp((r.latest as Row | null)?.captured_at)],
        ["Snapshot", (r) => ((r.latest as Row | null) ? <Mono>{str((r.latest as Row).id).slice(0, 8)}…</Mono> : "—")],
      ]}
    />
  );
}

/** Where this permit record came from: portal page, jobs, and the portal account links. */
export function PermitProvenance({ permit, snapshots, sources }: { permit: Row; snapshots: Row[]; sources: Row[] }) {
  const runIds = [...new Set(snapshots.map((s) => str(s.run_id)).filter(Boolean))];
  return (
    <FieldList
      fields={[
        ["Adapter", dash(permit.adapter_key)],
        ["Portal record id", dash(permit.portal_record_id)],
        [String(permit.adapter_key) === "arlington-accela" ? "Accela record" : "Portal page (open from the DC dashboard)", String(permit.adapter_key) === "arlington-accela" ? <Mono>{dash(permit.portal_record_id)}</Mono> : <Mono>{dcProjectPageUrl(permit.portal_record_id)}</Mono>],
        ["Sync jobs that wrote snapshots", runIds.length ? <span className="space-y-1">{runIds.map((id) => <Mono key={id}>{id} </Mono>)}</span> : "—"],
        ["Portal accounts listing it", String(sources.length)],
        ["First seen", formatTimestamp(permit.first_seen_at)],
        ["Last seen on portal", formatTimestamp(permit.last_seen_at)],
        ["Last synced", formatTimestamp(permit.last_synced_at)],
        ["Last changed", formatTimestamp(permit.last_changed_at)],
        ["Record id", <Mono>{dash(permit.id)}</Mono>],
      ]}
    />
  );
}

function DiagnosticsBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h4 className="text-sm font-semibold">{title}</h4>
      {children}
    </section>
  );
}

/**
 * Admin-only: extraction provenance, hashes, snapshot and job ids, source routes and portal ids.
 * Renders nothing for anyone else. RLS is still the data boundary; this only hides the detail.
 */
export function PermitDiagnosticsView({ isAdmin, detail }: { isAdmin: boolean; detail: PermitDetail }) {
  if (!isAdmin) return null;
  const states = sectionStateMap(detail.sections);
  return (
    <div className="space-y-6" data-permit-diagnostics>
      <DiagnosticsBlock title="Extraction by section">
        <ExtractionOverview states={detail.sections} snapshots={detail.snapshots} />
      </DiagnosticsBlock>
      <DiagnosticsBlock title="Provenance">
        <PermitProvenance permit={detail.permit} snapshots={detail.snapshots} sources={detail.sources} />
      </DiagnosticsBlock>
      <DiagnosticsBlock title="Section sources and hashes">
        <div className="space-y-3">
          {PERMIT_SECTIONS.map((s) => <SectionProvenance key={s} section={s} state={states.get(s) ?? null} snapshots={detail.snapshots} adapterKey={str(detail.permit.adapter_key)} />)}
        </div>
      </DiagnosticsBlock>
      <DiagnosticsBlock title="Portal accounts">
        <SourcesView sources={detail.sources} />
      </DiagnosticsBlock>
      <DiagnosticsBlock title="Task and workflow ids">
        <SimpleTable
          empty="No tasks or workflows."
          rows={[
            ...currentRows(detail.workflows).map((w) => ({ id: w.id, kind: "Workflow", name: w.name, portal_id: w.portal_workflow_id, hash: w.content_hash })),
            ...currentRows(detail.tasks).map((t) => ({ id: t.id, kind: "Task", name: t.name, portal_id: t.portal_task_id, hash: t.content_hash })),
          ]}
          columns={[
            ["Kind", (r) => dash(r.kind)],
            ["Name", (r) => dash(r.name)],
            ["Portal id", (r) => <Mono>{dash(r.portal_id)}</Mono>],
            ["Content hash", (r) => (r.hash ? <Mono>{str(r.hash).slice(0, 16)}…</Mono> : "—")],
          ]}
        />
      </DiagnosticsBlock>
      <DiagnosticsBlock title="File capture">
        <SimpleTable
          empty="No files."
          rows={currentRows(detail.documents)}
          columns={[
            ["File", (r) => <span className="break-all">{dash(r.file_name)}</span>],
            ["Portal file id", (r) => <Mono>{dash(r.portal_file_id)}</Mono>],
            ["Folder id", (r) => <Mono>{dash(r.portal_folder_id)}</Mono>],
            ["Download permitted", (r) => yesNo(r.download_permitted)],
            ["Download status", (r) => dash(r.download_status)],
            ["Access path", (r) => dash(r.capture_access_path)],
            ["Source", (r) => [str(r.capture_source_endpoint), r.capture_is_rendition === true ? "rendition" : ""].filter(Boolean).join(" · ") || "—"],
            ["Size matches portal", (r) => yesNo(r.size_matches_portal)],
            ["Attempts", (r) => [str(r.capture_attempts ?? ""), r.capture_next_attempt_at ? `next ${formatTimestamp(r.capture_next_attempt_at)}` : ""].filter(Boolean).join(" · ") || "—"],
            ["Storage path", (r) => <Mono>{dash(r.storage_path)}</Mono>],
            ["SHA-256", (r) => (r.sha256 ? <Mono>{str(r.sha256).slice(0, 16)}…</Mono> : "—")],
            ["Error", (r) => dash(r.download_error)],
          ]}
        />
      </DiagnosticsBlock>
      <DiagnosticsBlock title="Report capture">
        <SimpleTable
          empty="No reports."
          rows={currentRows(detail.reports)}
          columns={[
            ["Report", (r) => dash(r.name)],
            ["Report key", (r) => <Mono>{dash(r.report_key)}</Mono>],
            ["Portal report id", (r) => <Mono>{dash(r.portal_report_id)}</Mono>],
            ["Content status", (r) => dash(r.content_status ?? "not_captured (column missing)")],
            ["Latest content id", (r) => <Mono>{dash(r.latest_content_id)}</Mono>],
            ["Attempts", (r) => [str(r.content_attempts ?? ""), r.content_next_attempt_at ? `next ${formatTimestamp(r.content_next_attempt_at)}` : ""].filter(Boolean).join(" · ") || "—"],
            ["Error", (r) => dash(r.content_error)],
          ]}
        />
      </DiagnosticsBlock>
    </div>
  );
}
