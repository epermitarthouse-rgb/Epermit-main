import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import React, { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { PermitDownstreamDisclosure, PermitDownstreamDisclosureView, PermitDownstreamMatrixView } from "./PermitDownstreamMatrix";
import { ArlingtonRecordView } from "./ArlingtonRecordView";
import { PermitQueueDetailView } from "./PermitQueueDetailView";
import { PermitQueueGateView } from "./PermitQueueGate";
import { PermitListTable } from "./PermitRepositoryViews";
import {
  FilesSectionView,
  PermitDiagnosticsView,
  ReportContentBody,
  ReportsSectionView,
  ReviewsSectionView,
  StatusSectionView,
  TasksSectionView,
} from "./PermitSectionViews";
import type { PermitDetail, PermitListRow } from "@/lib/centralPermits";
import { mapPermitDownstreamRows } from "@/lib/permitDownstreamMatrix";

(globalThis as { React?: typeof React }).React = React;

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(__dirname, rel), "utf8");
const render = (el: ReactElement) => renderToStaticMarkup(createElement(MemoryRouter, null, el));

type Row = Record<string, unknown>;
const ok = (section: string): Row => ({ section, status: "ok", source_kind: "json", item_count: 1, last_ok_at: "2026-11-11T03:40:00Z", content_hash: "feedfacefeedface0000" });

const detail = (over: Partial<PermitDetail> = {}): PermitDetail => ({
  permit: { id: "p-1", adapter_key: "dc-projectdox", portal_record_id: "4242", permit_number: "D2500488", jurisdiction: "Washington DC", status_raw: "Resubmit", description: "Tenant fit-out", address: "1 Main St" },
  sections: ["status", "info", "tasks", "workflows", "reviews", "files", "reports"].map(ok),
  comments: [{ id: "c1", portal_comment_key: "k1", ref_number: 1, cycle: 1, department: "Zoning", status: "Unresolved", body: "Provide setbacks" }],
  responses: [{ id: "r1", comment_key: "k1", seq: 1, responder_role: "Applicant", body: "See sheet A-101" }],
  workflows: [{ id: "w1", name: "Plan Review", state: "Active", portal_workflow_id: "WF-555", content_hash: "wfhash00000000000000" }],
  tasks: [{ id: "t1", name: "Resubmit plans", group_name: "Applicant", status: "Open", portal_task_id: "TASK-777" }],
  folders: [{ id: "f1", portal_folder_id: "9", name: "Drawings", download_permitted: true }],
  documents: [{ id: "d1", portal_file_id: "FILE-1", portal_folder_id: "9", file_name: "A-101.pdf", version: 1, download_permitted: true, download_status: "stored", storage_path: "p-1/files/FILE-1_A-101.pdf", sha256: "shashashashashasha00" }],
  reports: [{ id: "rep1", report_key: "14", name: "Plan Review - Review Comments", portal_report_id: "14" }],
  changes: [],
  sources: [{ credential_id: "cred-1234-5678", first_seen_at: null, last_seen_at: null }],
  snapshots: [{ id: "snap-0001-xyz", section: "status", source_kind: "json", run_id: "run-9999-abcd", captured_at: "2026-11-11T03:40:00Z", payload: { ProjectStatus: "Resubmit" } }],
  ...over,
});

const DIAGNOSTICS = /run-9999-abcd|snap-0001-xyz|feedfacefeedface|TASK-777|WF-555|FILE-1<|cred-1234|shashasha|GetWorkflowInstanceStatusData|data-permit-diagnostics/;
const MUTATION_CONTROL = /<button[^>]*>[^<]*(Accept|Complete|Upload|Respond|Reply|Submit|Resubmit|Assign|Approve|Mark as|Delete|Save)[^<]*<\/button>/i;

describe("Permit Queue list", () => {
  const row = (over: Partial<PermitListRow> = {}): PermitListRow => ({
    id: "p-1", adapter_key: "dc-projectdox", jurisdiction: "Washington DC", permit_number: "D2500488", title: "Title", description: "Tenant fit-out",
    address: "1 Main St", status: "resubmit", status_raw: "Resubmit", review_type: null, unresolved_comments: 2, uncompleted_tasks: 3,
    last_synced_at: null, last_changed_at: null, removed_from_portal_at: null, matched_in: null, total_count: 1, ...over,
  });

  it("shows the portal dashboard columns and the project link", () => {
    const html = render(createElement(PermitListTable, { rows: [row(), row({ id: "p-2", permit_number: "B1" })], linkCounts: new Map([["p-1", 2]]) }));
    for (const h of ["Permit number", "Description", "Location", "Status", "Tasks", "Project"]) assert.match(html, new RegExp(`>${h}<`));
    assert.match(html, /Tenant fit-out/);
    assert.match(html, /1 Main St/);
    assert.match(html, />3</);
    assert.match(html, /Linked \(2\)/);
    assert.match(html, /Not linked/);
    assert.match(html, /href="\/permit-queue\/p-1"/);
  });
});

describe("Permit Queue detail", () => {
  it("shows the tabs in portal order, then History; Diagnostics only for admins", () => {
    const user = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: false }));
    const order = [...user.matchAll(/data-permit-tab="([a-z]+)"/g)].map((m) => m[1]);
    assert.ok(!user.includes("Downstream"), "no Downstream tab in the tab bar");
    assert.deepEqual(order, ["tasks", "files", "status", "info", "reports", "reviews", "history"]);
    assert.doesNotMatch(user, DIAGNOSTICS);
    const admin = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: true, defaultTab: "diagnostics" }));
    assert.deepEqual([...admin.matchAll(/data-permit-tab="([a-z]+)"/g)].map((m) => m[1]).at(-1), "diagnostics");
    assert.match(admin, /data-permit-diagnostics/);
    assert.match(admin, /run-9999-abcd/);
  });

  it("opens on Tasks and renders each tab's content without diagnostics", () => {
    const html = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: false }));
    assert.match(html, /Resubmit plans/);
    for (const tab of ["files", "status", "info", "reports", "reviews"] as const) {
      const t = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: false, defaultTab: tab }));
      assert.doesNotMatch(t, DIAGNOSTICS, `diagnostics leaked into ${tab}`);
    }
    assert.match(render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: false, defaultTab: "reviews" })), /Provide setbacks/);
    assert.match(render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: false, defaultTab: "files" })), /A-101\.pdf/);
  });

  // Radix renders only the active tab's content, so each render shows one tab.
  it("Tasks shows the active tasks, then the workflows table (as on the portal); Status no longer repeats it", () => {
    const steps = { id: "snap-2", section: "status", source_kind: "json", run_id: "r", captured_at: "2026-11-11T03:41:00Z", payload: { SubWorkflows: [{ SubWorkflow: "Intake review", StatusName: "Done" }] } };
    const noTasks = detail({ tasks: [], workflows: [{ id: "w1", name: "Plan Review", state: "Completed" }], snapshots: [steps] });
    const tasks = render(createElement(PermitQueueDetailView, { detail: noTasks, isAdmin: false }));
    assert.match(tasks, /The portal listed no open tasks/);
    assert.match(tasks, />Workflows</);
    assert.match(tasks, /Plan Review/);
    assert.ok(tasks.indexOf("open tasks") < tasks.indexOf(">Workflows<"), "tasks first, then the workflow table");
    assert.doesNotMatch(tasks, /Review steps/);
    const status = render(createElement(PermitQueueDetailView, { detail: noTasks, isAdmin: false, defaultTab: "status" }));
    assert.doesNotMatch(status, />Workflows</);
    assert.doesNotMatch(status, /Plan Review/);
    assert.match(status, /Review steps/);
    assert.match(status, /Intake review/);
  });

  it("Arlington uses the portal's names, groups and folders inside the same tabs", () => {
    const dc = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: false }));
    assert.match(dc, />Tasks</);
    assert.match(dc, />Workflows</);
    assert.doesNotMatch(dc, />Processing Status</);
    const base = detail();
    const arlington = detail({
      permit: { ...base.permit, adapter_key: "arlington-accela", jurisdiction: "Arlington County", permit_number: "CTBO26-01812", status_raw: "Finaled", portal_record_id: "26REC-00000-009BF|Building" },
      tasks: [
        { id: "t1", name: "Revisions Required", workflow_portal_id: "Final Review", group_name: "OnBase Plan Review", status: "Revisions Required" },
        { id: "t2", name: "Final Building", workflow_portal_id: "Inspections", group_name: "Inspection", status: "Finaled" },
      ],
      workflows: [{ id: "w1", name: "Final Review", state: "Previously active" }],
      comments: [{ id: "c1", ref_number: null, comment_type: "CB-1", portal_comment_key: "CB-1", cycle: 1, department: "Review Comments", status: "Open", body: "Open comment" }],
      folders: [
        { id: "e", portal_folder_id: "eplan", name: "ePlan Review" },
        { id: "p", portal_folder_id: "eplan:plans", name: "Plans & Documents", parent_portal_folder_id: "eplan" },
        { id: "s", portal_folder_id: "eplan:plans:supporting-documents", name: "Supporting Documents", parent_portal_folder_id: "eplan:plans" },
        { id: "m", portal_folder_id: "eplan:results", name: "Review Results & Mark-ups", parent_portal_folder_id: "eplan" },
        { id: "a", portal_folder_id: "eplan:approved", name: "Approved Documents", parent_portal_folder_id: "eplan" },
      ],
      documents: [
        { id: "d1", portal_file_id: "eplan:2831043", portal_folder_id: "eplan:approved", file_name: "Review Results Letter", download_permitted: true, download_status: "stored", storage_path: "p/files/letter.pdf" },
        { id: "d2", portal_file_id: "listed", portal_folder_id: "eplan:plans:supporting-documents", file_name: "CO_Commercial_Report.pdf", download_permitted: false, download_status: "not_permitted" },
      ],
      snapshots: [
        { id: "s1", section: "status", source_kind: "html", captured_at: "2026-11-11T03:40:00Z", payload: { header: { statusRaw: "Finaled", expirationRaw: "05/03/2027", reviewType: "116", module: "Building" } } },
        { id: "s2", section: "info", source_kind: "html", captured_at: "2026-11-11T03:40:00Z", payload: { groups: [
          { title: "Record Details", fields: [{ label: "Address", value: "4300 WILSON BLVD 220" }] },
          { title: "Related Records", rows: [
            { permitNumber: "COFO26-00417", recordType: "Certificate of Occupancy", module: "Zoning", statusRaw: "Finaled", dateRaw: "05/03/2026" },
            { permitNumber: "CEPL21-00073", recordType: "ProjecInformatio Is the work in a residential building that is 3 stories CNT_1 qty_dflu CEPL21-00073" },
          ] },
          { title: "Project Information", fields: [{ label: "ePlan Status", value: "Permit Issued" }] },
        ] } },
      ],
    });
    const tasks = render(createElement(PermitQueueDetailView, { detail: arlington, isAdmin: false }));
    assert.match(tasks, /Record Info/);
    assert.match(tasks, />Processing Status</);
    assert.match(tasks, /Record Details/);
    assert.match(tasks, /Related Records/);
    assert.match(tasks, /Attachments/);
    assert.match(tasks, /Inspections/);
    assert.match(tasks, /Payments/);
    assert.match(tasks, /Plan Review/);
    assert.match(tasks, /Record CTBO26-01812/);
    assert.match(tasks, /Record Status: Finaled/);
    assert.match(tasks, /Final Review/);
    assert.match(tasks, /Previously active/);
    assert.match(tasks, /Marked as Revisions Required/);
    assert.doesNotMatch(tasks, /Assigned to this account/);
    assert.doesNotMatch(tasks, />Workflows</);
    assert.doesNotMatch(tasks, /Final Building/);
    const status = render(createElement(PermitQueueDetailView, { detail: arlington, isAdmin: false, defaultTab: "status" }));
    assert.match(status, /Finaled/);
    assert.match(status, /05\/03\/2027/);
    assert.match(status, /116/);
    assert.match(status, /The county map stays on the portal/);
    assert.doesNotMatch(status, /Project status/);
    const info = render(createElement(PermitQueueDetailView, { detail: arlington, isAdmin: false, defaultTab: "info" }));
    assert.match(info, /4300 WILSON BLVD 220/);
    const related = render(createElement(ArlingtonRecordView, { detail: arlington, isAdmin: false, panel: "related_records" }));
    assert.match(related, /COFO26-00417/);
    assert.match(related, /Certificate of Occupancy/);
    assert.match(related, />Module</);
    assert.match(related, />Status</);
    assert.match(related, />Date</);
    assert.match(related, /05\/03\/2026/);
    assert.doesNotMatch(related, /ProjecInformatio/);
    assert.doesNotMatch(related, /CEPL21-00073/);
    assert.doesNotMatch(related, /ePlan Status/);
    const blobOnly = detail({
      ...arlington,
      snapshots: arlington.snapshots.map((snap) => snap.section === "info" ? {
        ...snap,
        payload: { groups: [
          { title: "Related Records", rows: [{ permitNumber: "CEPL21-00073", recordType: "ProjecInformatio Is the work in a residential building that is 3 stories CNT_1 qty_dflu" }] },
          { title: "Project Information", fields: [{ label: "ePlan Status", value: "Permit Issued" }] },
        ] },
      } : snap),
    });
    const emptyRelated = render(createElement(ArlingtonRecordView, { detail: blobOnly, isAdmin: false, panel: "related_records" }));
    assert.match(emptyRelated, /Related records were not confirmed on this capture/);
    assert.doesNotMatch(emptyRelated, /The portal listed no related records/);
    assert.doesNotMatch(emptyRelated, /ProjecInformatio/);
    assert.doesNotMatch(emptyRelated, /CEPL21-00073/);
    const confirmedNone = detail({
      ...arlington,
      snapshots: arlington.snapshots.map((snap) => snap.section === "info" ? {
        ...snap,
        payload: { groups: [{ title: "Related Records", rows: [], confirmedEmpty: true }] },
      } : snap),
    });
    const confirmedRelated = render(createElement(ArlingtonRecordView, { detail: confirmedNone, isAdmin: false, panel: "related_records" }));
    assert.match(confirmedRelated, /The portal listed no related records/);
    const blobPlan = render(createElement(ArlingtonRecordView, { detail: blobOnly, isAdmin: false, panel: "plan_review" }));
    assert.match(blobPlan, /ePlan Status/);
    assert.match(blobPlan, /Permit Issued/);
    assert.doesNotMatch(blobPlan, /ProjecInformatio/);
    const plan = render(createElement(PermitQueueDetailView, { detail: arlington, isAdmin: false, defaultTab: "reviews" }));
    assert.match(plan, /ePlan Status/);
    assert.match(plan, /Permit Issued/);
    assert.doesNotMatch(plan, /ProjecInformatio/);
    assert.match(plan, /Approved Documents/);
    assert.match(plan, /Supporting Documents/);
    assert.match(plan, /Review Results &amp; Mark-ups/);
    assert.match(plan, /Not downloadable on portal/);
    assert.match(plan, /Review Comments \(1\)/);
    assert.match(plan, /CB-1/);
    assert.match(plan, /Open comment/);
    const inspections = render(createElement(ArlingtonRecordView, { detail: arlington, isAdmin: false, panel: "inspections" }));
    assert.match(inspections, /Final Building/);
    const payments = render(createElement(ArlingtonRecordView, { detail: arlington, isAdmin: false, panel: "payments" }));
    assert.match(payments, /no amounts are shown/);
  });

  describe("Arlington record fixes (module, same-name files, review history)", () => {
    const base = detail();
    const arl = (over: Partial<PermitDetail> = {}): PermitDetail => detail({
      permit: { ...base.permit, adapter_key: "arlington-accela", jurisdiction: "Arlington County", permit_number: "COFO25-00233", title: "Certificate of Occupancy", status_raw: "Awaiting Inspection", portal_record_id: "25REC-00000-0080Q|Zoning" },
      sections: ["status", "info", "tasks", "workflows", "reviews", "files"].map(ok),
      comments: [], responses: [],
      workflows: [
        { id: "w1", name: "Plan Review", state: "Complete" },
        { id: "h1", name: "Zoning Permit Tech", subtype: "Review Status & History", state: "Accepted", coordinator_group: "Zoning Permit Tech", version_num: 2, version_title: "Complete", started_at: "2025-12-30T00:00:00Z", completed_at: "2026-01-05T00:00:00Z" },
        { id: "h2", name: "ISD - Permit Specialist: Intake", subtype: "Review Status & History", state: "Accepted", coordinator_group: "ISD - Permit Specialist: Intake", version_num: 1, version_title: "Complete", started_at: "2025-12-23T00:00:00Z", completed_at: "2025-12-29T00:00:00Z" },
      ],
      tasks: [{ id: "t1", name: "Approved", workflow_portal_id: "Plan Review", status: "Approved" }],
      folders: [
        { id: "r", portal_folder_id: "accela", name: "Record Info" },
        { id: "a", portal_folder_id: "accela:attachments", name: "Attachments", parent_portal_folder_id: "accela", files_count: 3 },
        { id: "e", portal_folder_id: "eplan", name: "ePlan Review" },
        { id: "m", portal_folder_id: "eplan:results", name: "Review Results & Mark-ups", parent_portal_folder_id: "eplan", files_count: 3 },
      ],
      documents: [
        { id: "d1", portal_file_id: "accela:ctl02", portal_folder_id: "accela:attachments", file_name: "Review Results Letter - 12/2/2025", uploaded_at: "2025-12-02T00:00:00Z", download_permitted: true, download_status: "stored", storage_path: "p/a.pdf" },
        { id: "d2", portal_file_id: "accela:ctl03", portal_folder_id: "accela:attachments", file_name: "Review Results Letter - 12/2/2025", uploaded_at: "2025-12-02T00:00:00Z", download_permitted: true, download_status: "stored", storage_path: "p/b.pdf" },
        { id: "d3", portal_file_id: "eplan:1", portal_folder_id: "eplan:results", file_name: "Review Results Letter - 4/15/2025", uploaded_at: "2025-04-15T00:00:00Z", download_permitted: true, download_status: "stored", storage_path: "p/c.pdf" },
      ],
      snapshots: [
        // An older capture: the header has no module and the status was read as Expired.
        { id: "s1", section: "status", source_kind: "html", captured_at: "2026-12-04T06:34:00Z", payload: { header: { statusRaw: "Awaiting Inspection", expirationRaw: "05/29/2027" } } },
        { id: "s2", section: "info", source_kind: "html", captured_at: "2026-12-04T06:34:00Z", payload: { groups: [{ title: "Record Details", fields: [{ label: "Work Location", value: "4834 LANGSTON BLVD" }] }] } },
      ],
      ...over,
    });

    it("fills the blank Module from the record id and shows the record title and status", () => {
      const html = render(createElement(ArlingtonRecordView, { detail: arl(), isAdmin: false, panel: "record_details" }));
      assert.match(html, /Certificate of Occupancy/);
      assert.match(html, /Record Status: Awaiting Inspection/);
      assert.match(html, /Module:<\/span> Zoning/);
      const stored = arl({ snapshots: [{ id: "s1", section: "status", source_kind: "html", captured_at: "2026-12-04T06:34:00Z", payload: { header: { statusRaw: "Awaiting Inspection", module: "Building" } } }] });
      assert.match(render(createElement(ArlingtonRecordView, { detail: stored, isAdmin: false, panel: "record_details" })), /Module:<\/span> Building/);
    });

    it("keeps two attachments with one name and one date as two rows", () => {
      const html = render(createElement(ArlingtonRecordView, { detail: arl(), isAdmin: false, panel: "attachments" }));
      assert.equal((html.match(/Review Results Letter - 12\/2\/2025/g) ?? []).length, 2);
      assert.doesNotMatch(html, /Earlier versions/);
    });

    it("shows Review Status & History under Plan Review and not as a Processing Status stage", () => {
      const plan = render(createElement(ArlingtonRecordView, { detail: arl(), isAdmin: false, panel: "plan_review" }));
      assert.match(plan, /data-review-history/);
      assert.match(plan, /Review Status &amp; History \(2\)/);
      assert.equal((plan.match(/data-review-history-row/g) ?? []).length, 2);
      assert.match(plan, /Zoning Permit Tech/);
      assert.match(plan, /12\/30\/2025 - 01\/05\/2026 \(Complete\)/);
      assert.ok(plan.indexOf("Zoning Permit Tech") < plan.indexOf("ISD - Permit Specialist: Intake"), "latest cycle first");
      const processing = render(createElement(ArlingtonRecordView, { detail: arl(), isAdmin: false, panel: "processing_status" }));
      assert.doesNotMatch(processing, /Zoning Permit Tech/);
      assert.match(processing, /Plan Review/);
    });
  });

  describe("Arlington record navigation follows what the portal offers for each record", () => {
    const base = detail();
    const portalNav = (html: string) => (/data-arlington-nav[^>]*>([\s\S]*?)<\/nav>/.exec(html) ?? [])[1] ?? "";
    const pilotNav = (html: string) => (/data-permitpilot-nav[^>]*>([\s\S]*?)<\/div>/.exec(html) ?? [])[1] ?? "";
    const record = (over: Partial<PermitDetail> = {}): PermitDetail => detail({
      permit: { ...base.permit, adapter_key: "arlington-accela", jurisdiction: "Arlington County", permit_number: "LDAP23-00156-RA1", status_raw: "Issued", portal_record_id: "25REC-00000-00QZ7|Building" },
      sections: ["status", "info", "tasks", "workflows", "files"].map(ok).concat([{ section: "reviews", status: "partial", item_count: 0 }, { section: "reports", status: "absent" }]),
      comments: [],
      responses: [],
      workflows: [{ id: "w1", name: "Plan Review", state: "Complete" }],
      tasks: [{ id: "t1", name: "Approved", workflow_portal_id: "Plan Review", status: "Approved" }],
      folders: [
        { id: "r", portal_folder_id: "accela", name: "Record Info" },
        { id: "a", portal_folder_id: "accela:attachments", name: "Attachments", parent_portal_folder_id: "accela", files_count: 1 },
        { id: "e", portal_folder_id: "eplan", name: "ePlan Review", files_count: 0 },
      ],
      documents: [{ id: "d1", portal_file_id: "accela:receipt", portal_folder_id: "accela:attachments", file_name: "Receipt", download_permitted: true, download_status: "stored", storage_path: "p/files/receipt.pdf" }],
      snapshots: [
        { id: "s1", section: "status", source_kind: "html", captured_at: "2026-12-04T06:34:00Z", payload: { header: { statusRaw: "Issued", module: "Building" } } },
        { id: "s2", section: "info", source_kind: "html", captured_at: "2026-12-04T06:34:00Z", payload: { groups: [{ title: "Record Details", fields: [{ label: "Work Location", value: "4834 LANGSTON BLVD" }] }] } },
      ],
      ...over,
    });

    it("hides Plan Review when the portal says the record does not use it, and never opens it from a link", () => {
      const html = render(createElement(PermitQueueDetailView, { detail: record(), isAdmin: true, defaultTab: "reviews" }));
      const nav = portalNav(html);
      for (const label of ["Record Details", "Processing Status", "Related Records", "Attachments", "Inspections", "Payments"]) assert.match(nav, new RegExp(label));
      assert.doesNotMatch(nav, /Plan Review/);
      assert.doesNotMatch(html, /ePlan Review/);
      assert.doesNotMatch(html, /Review Comments \(/);
      assert.match(html, /<h2[^>]*>Processing Status<\/h2>/, "a Plan Review link falls back to Processing Status");
      assert.doesNotMatch(nav, /History|Diagnostics/);
      assert.match(pilotNav(html), /PermitPilot/);
      assert.match(pilotNav(html), /History/);
      assert.match(pilotNav(html), /Diagnostics/);
      const attachments = render(createElement(ArlingtonRecordView, { detail: record(), isAdmin: false, panel: "attachments" }));
      assert.match(attachments, /Receipt/);
      assert.doesNotMatch(attachments, /ePlan Review/);
    });

    it("hides Plan Review without any evidence that the portal offers it", () => {
      const none = record({ folders: [], documents: [] });
      assert.doesNotMatch(portalNav(render(createElement(ArlingtonRecordView, { detail: none, isAdmin: false }))), /Plan Review/);
      const bareRoot = record({ folders: [{ id: "e", portal_folder_id: "eplan", name: "ePlan Review", files_count: null }], documents: [] });
      assert.doesNotMatch(portalNav(render(createElement(ArlingtonRecordView, { detail: bareRoot, isAdmin: false }))), /Plan Review/);
    });

    it("shows Plan Review as empty, without empty folders, when every ePlan store listed no files", () => {
      const empty = record({
        folders: [
          { id: "e", portal_folder_id: "eplan", name: "ePlan Review", files_count: null },
          { id: "p", portal_folder_id: "eplan:plans", name: "Plans & Documents", parent_portal_folder_id: "eplan", files_count: 0 },
          { id: "m", portal_folder_id: "eplan:results", name: "Review Results & Mark-ups", parent_portal_folder_id: "eplan", files_count: 0 },
        ],
        documents: [],
      });
      const html = render(createElement(ArlingtonRecordView, { detail: empty, isAdmin: false, panel: "plan_review" }));
      assert.match(portalNav(html), /Plan Review/);
      assert.match(html, /data-section-notice="empty"/);
      assert.match(html, /lists no documents or comments/);
      assert.doesNotMatch(html, /Plans &amp; Documents/);
      assert.doesNotMatch(html, /No file copies are stored yet/);
    });

    it("keeps earlier ePlan files when the portal no longer offers Plan Review", () => {
      const earlier = record({
        folders: [
          { id: "e", portal_folder_id: "eplan", name: "ePlan Review", files_count: 0 },
          { id: "p", portal_folder_id: "eplan:plans", name: "Plans & Documents", parent_portal_folder_id: "eplan", files_count: 1, removed_at: "2026-12-03T00:00:00Z" },
        ],
        documents: [
          { id: "d1", portal_file_id: "eplan:1", portal_folder_id: "eplan:plans", file_name: "Site Plan.pdf", download_permitted: true, download_status: "stored", storage_path: "p/files/site.pdf" },
          { id: "d2", portal_file_id: "eplan:2", portal_folder_id: "eplan:plans", folder_name: "Plans & Documents", file_name: "Old Sheet.pdf", download_permitted: true, download_status: "stored", storage_path: "p/files/old.pdf", removed_at: "2026-12-03T00:00:00Z" },
        ],
      });
      const html = render(createElement(ArlingtonRecordView, { detail: earlier, isAdmin: false, panel: "plan_review" }));
      assert.match(portalNav(html), /Plan Review \(earlier capture\)/);
      assert.match(html, /data-section-notice="unavailable"/);
      assert.match(html, /does not use Plan Review/);
      assert.match(html, /Previously captured items are kept below/);
      assert.match(html, /Plans &amp; Documents/);
      assert.match(html, /Site Plan\.pdf/);
      assert.match(html, /Captured earlier, no longer listed by the portal \(1\)/);
      assert.match(html, /Old Sheet\.pdf/);
      assert.doesNotMatch(html, /portal lists 0/);
    });

    it("marks Plan Review as not opening when the portal stopped offering its documents", () => {
      const blocked = record({
        folders: [{ id: "e", portal_folder_id: "eplan", name: "ePlan Review" }, { id: "p", portal_folder_id: "eplan:plans", name: "Plans & Documents", parent_portal_folder_id: "eplan" }],
        documents: [
          { id: "d1", portal_file_id: "eplan:1", portal_folder_id: "eplan:plans", file_name: "Stored.pdf", download_permitted: true, download_status: "stored", storage_path: "p/files/s.pdf" },
          { id: "d2", portal_file_id: "eplan:2", portal_folder_id: "eplan:plans", file_name: "Pending.pdf", download_permitted: false, download_status: "not_permitted", download_error: "portal_section_unavailable: ePlan documents are not offered by the portal (unavailable)" },
        ],
      });
      const html = render(createElement(ArlingtonRecordView, { detail: blocked, isAdmin: false, panel: "plan_review" }));
      assert.match(portalNav(html), /Plan Review \(earlier capture\)/);
      assert.match(html, /data-section-notice="inaccessible"/);
      assert.match(html, /did not open on the portal during the last sync/);
      assert.match(html, /Stored\.pdf/);
      assert.match(html, /Pending\.pdf/);
    });

    it("shows a section only as the scraper recorded it, with empty, unavailable and inaccessible kept apart", () => {
      const status = { id: "s9", section: "status", source_kind: "html", captured_at: "2026-12-05T00:00:00Z", payload: {
        header: { statusRaw: "Issued" },
        navigation: { version: 1, sections: {
          attachments: { state: "empty" },
          related_records: { state: "inaccessible" },
          inspections: { state: "empty" },
          plan_review: { state: "available" },
          payments: { state: "unavailable" },
        } },
      } };
      const offered = record({ folders: [], documents: [], snapshots: [...record().snapshots, status] });
      const nav = portalNav(render(createElement(ArlingtonRecordView, { detail: offered, isAdmin: false })));
      assert.match(nav, /Plan Review/);
      assert.doesNotMatch(nav, /Payments/);
      assert.match(nav, /Related Records \(did not open\)/);
      const attachments = render(createElement(ArlingtonRecordView, { detail: offered, isAdmin: false, panel: "attachments" }));
      assert.match(attachments, /data-section-notice="empty"/);
      assert.match(attachments, /The portal listed no attachments/);
      assert.doesNotMatch(attachments, /No file copies are stored yet/);
      const related = render(createElement(ArlingtonRecordView, { detail: offered, isAdmin: false, panel: "related_records" }));
      assert.match(related, /data-section-notice="inaccessible"/);
      assert.doesNotMatch(related, /The portal listed no related records/);
      assert.match(render(createElement(ArlingtonRecordView, { detail: offered, isAdmin: false, panel: "inspections" })), /The portal listed no inspections/);
      const hidden = record({ snapshots: [...record().snapshots, { ...status, payload: { header: {}, navigation: { sections: { plan_review: { state: "unavailable" } } } } }] });
      assert.doesNotMatch(portalNav(render(createElement(ArlingtonRecordView, { detail: hidden, isAdmin: false }))), /Plan Review/);
    });
  });

  it("Files and Reports pills count stored content; a failed read keeps the read status", () => {
    const doc = (id: string, over: Row = {}): Row => ({ id, portal_file_id: id, portal_folder_id: "9", file_name: `${id}.pdf`, download_permitted: true, download_status: "pending", ...over });
    const docs = [
      doc("a", { download_status: "stored", storage_path: "p-1/files/a.pdf" }),
      doc("b", { download_status: "stored", storage_path: "p-1/files/b.pdf", download_permitted: false, capture_access_path: "viewer" }),
      doc("c"), doc("d", { download_status: "failed" }), doc("e", { download_status: "deferred_oversize" }),
      doc("gone", { removed_at: "2026-11-01T00:00:00Z" }),
    ];
    const reports = ["4", "12", "14", "15", "16"].map((k, i) => ({ id: `r${k}`, report_key: k, name: `R${k}`, content_status: i < 4 ? "captured" : "failed" }));
    const files = render(createElement(PermitQueueDetailView, { detail: detail({ documents: docs, reports }), isAdmin: false, defaultTab: "files" }));
    assert.match(files, /data-permit-content-pill="files"[^>]*>2 of 5 files stored · 2 pending · 1 too large</);
    const reps = render(createElement(PermitQueueDetailView, { detail: detail({ documents: docs, reports }), isAdmin: false, defaultTab: "reports" }));
    assert.match(reps, /data-permit-content-pill="reports"[^>]*>4 of 5 reports</);
    assert.doesNotMatch(reps, DIAGNOSTICS);
    const failedRead = detail({ documents: docs, sections: detail().sections.map((s) => (s.section === "files" ? { ...s, status: "failed", last_error: "session_ended" } : s)) });
    const blocked = render(createElement(PermitQueueDetailView, { detail: failedRead, isAdmin: false, defaultTab: "files" }));
    assert.doesNotMatch(blocked, /data-permit-content-pill/);
    assert.match(blocked, /Inaccessible \/ blocked/);
  });

  describe("portal limitations are not shown as outstanding work", () => {
    const base = (adapter_key: string, over: Partial<PermitDetail> = {}) =>
      detail({ permit: { ...detail().permit, adapter_key, status_raw: "In Review" }, ...over });
    const sections = (over: Record<string, Row>) =>
      detail().sections.map((s) => (over[String(s.section)] ? { ...s, ...over[String(s.section)] } : s));
    const BANNER = /Some tabs are not fully captured/;

    it("PGC: files the county viewer cannot render are labelled on the row and counted apart, with no amber banner", () => {
      const documents = [
        { id: "d1", portal_file_id: "F1", portal_folder_id: "9", file_name: "A.pdf", download_permitted: true, download_status: "stored", storage_path: "p/a.pdf" },
        { id: "d2", portal_file_id: "F2", portal_folder_id: "9", file_name: "B.pdf", download_permitted: true, download_status: "failed", capture_attempts: 1, download_error: "portal_changed: portal_document_not_rendered" },
        { id: "d3", portal_file_id: "F3", portal_folder_id: "9", file_name: "C.pdf", download_permitted: false, download_status: "not_permitted", capture_attempts: 0 },
      ];
      const html = render(createElement(PermitQueueDetailView, { detail: base("pgc-eplan", { documents }), isAdmin: false, defaultTab: "files" }));
      assert.match(html, /data-permit-content-pill="files"[^>]*>1 of 3 files stored · 1 pending · 1 unavailable on portal</);
      assert.match(html, /could not be rendered by the Prince George(&#x27;|')s County portal/);
      assert.match(html, /Not downloaded yet\. It stays queued for the next refresh\./);
      assert.doesNotMatch(html, BANNER);
      assert.match(html, /Some content is not available from the portal/);
    });

    it("DC: reviews captured with the portal's own count off is informational, and the tab says so", () => {
      const d = base("dc-projectdox", { sections: sections({ reviews: { status: "partial", item_count: 12 } }) });
      const html = render(createElement(PermitQueueDetailView, { detail: d, isAdmin: false, defaultTab: "reviews" }));
      assert.doesNotMatch(html, BANNER);
      assert.match(html, /Some content is not available from the portal/);
      assert.match(html, /data-permit-portal-limit="reviews"[^>]*>Portal limitation</);
    });

    it("DC: a section that really failed to read still raises the amber banner", () => {
      const d = base("dc-projectdox", { sections: sections({ reviews: { status: "failed", last_error: "timeout" } }) });
      assert.match(render(createElement(PermitQueueDetailView, { detail: d, isAdmin: false })), BANNER);
    });

    it("Montgomery: a 404 on a view-only file and a missing workflow report read as the portal's limit", () => {
      const documents = [{ id: "d1", portal_file_id: "F1", portal_folder_id: "9", file_name: "A.docx", download_permitted: false, download_status: "failed", capture_attempts: 1, download_error: "portal API answered 404 (RetrieveFile)" }];
      const reports = [{ id: "r1", report_key: "14", name: "Plan Review", content_status: "failed", content_error: "report_needs_workflow: none" }];
      const files = render(createElement(PermitQueueDetailView, { detail: base("montgomery-projectdox", { documents, reports }), isAdmin: false, defaultTab: "files" }));
      assert.match(files, /The portal could not provide this file/);
      assert.match(files, /data-permit-content-pill="files"[^>]*>0 of 1 files stored · 1 unavailable on portal</);
      const reps = render(createElement(PermitQueueDetailView, { detail: base("montgomery-projectdox", { documents, reports }), isAdmin: false, defaultTab: "reports", reportsActions: { exports: {}, onOpenFile: () => undefined, renderDetails: () => null } }));
      assert.match(reps, /Not available yet\. The portal lists this report without a workflow/);
      assert.match(reps, /Not available on portal/);
      assert.doesNotMatch(reps, /Capture failed/);
    });

    it("DC: a report is called a server error only when its stored text proves it", () => {
      const reports = [{ id: "r1", report_key: "12", name: "Review Comments", content_status: "failed", content_error: "report rendered without an exported file" }];
      const unconfirmed = render(createElement(PermitQueueDetailView, { detail: base("dc-projectdox", { reports }), isAdmin: false, defaultTab: "reports" }));
      assert.match(unconfirmed, /Capture failed/);
      const confirmed = render(createElement(PermitQueueDetailView, { detail: base("dc-projectdox", { reports }), isAdmin: false, defaultTab: "reports", viewerErrorReportKeys: new Set(["12"]) }));
      assert.match(confirmed, /report viewer shows a server configuration error/);
      assert.doesNotMatch(confirmed, /Capture failed/);
    });

    it("Arlington keeps its own record view and wording", () => {
      const html = render(createElement(PermitQueueDetailView, { detail: base("arlington-accela"), isAdmin: false }));
      assert.doesNotMatch(html, /Some content is not available from the portal/);
      assert.doesNotMatch(html, /data-permit-portal-limit/);
    });
  });

  const matrix = () => createElement(PermitDownstreamMatrixView, {
    permitNumber: "D2500488",
    rows: [{
      id: "c1",
      refNumber: "1",
      cycle: "2",
      department: "Zoning",
      commentType: "Correction",
      fileName: "sheet.pdf",
      reviewedAt: "2026-02-02T15:00:00Z",
      body: "BODY-LIVE",
      status: "Unresolved",
      responses: [
        { id: "r1", seq: 1, role: "Applicant", body: "REPLY-1", respondedAt: "" },
        { id: "r2", seq: 2, role: "Reviewer", body: "REPLY-2", respondedAt: "" },
      ],
      discipline: "Zoning",
      codeReference: "IBC 101",
      guidance: "GUIDE-LIVE",
    }],
    links: [{ project_id: "proj-1", project_name: "Alpha Project" }],
  });

  it("Downstream is not a tab, even when the detail view is told to open it; admins keep Diagnostics", () => {
    for (const isAdmin of [false, true]) {
      const html = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin, defaultTab: "downstream" as never }));
      assert.doesNotMatch(html, /data-permit-tab="downstream"/);
      assert.doesNotMatch(html, /data-testid="permit-downstream-matrix"/);
    }
  });

  it("the Downstream button renders closed in the box, without the matrix", () => {
    const html = render(createElement(PermitDownstreamDisclosure, null, matrix()));
    assert.match(html, /data-testid="permit-downstream-button"[^>]*>Downstream</);
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(html, /data-testid="permit-downstream-matrix"/);
    assert.doesNotMatch(html, /BODY-LIVE/);
  });

  it("clicking Downstream toggles the existing matrix inline: same columns, thread order, project link", () => {
    let toggled = 0;
    const view = (open: boolean) =>
      PermitDownstreamDisclosureView({ open, onToggle: () => { toggled += 1; }, children: matrix() }) as ReactElement<{ children: ReactElement[] }>;
    const button = view(false).props.children[0] as ReactElement<{ onClick: () => void }>;
    button.props.onClick();
    assert.equal(toggled, 1);
    const open = render(createElement(PermitDownstreamDisclosure, { defaultOpen: true }, matrix()));
    assert.match(open, /aria-expanded="true"/);
    assert.match(open, /Downstream · D2500488/);
    for (const col of ["Comment", "Status", "Response", "Discipline", "Code reference", "Preliminary guidance"]) {
      assert.match(open, new RegExp(`<th[^>]*>${col}</th>`));
    }
    assert.match(open, /BODY-LIVE/);
    assert.match(open, /Ref #1/);
    assert.match(open, /Cycle 2/);
    assert.match(open, /data-downstream-status="Unresolved"/);
    assert.ok(open.indexOf("REPLY-1") < open.indexOf("REPLY-2"));
    assert.match(open, /data-downstream-discipline="Zoning"/);
    assert.match(open, /IBC 101/);
    assert.match(open, /GUIDE-LIVE/);
    assert.match(open, /href="\/response-matrix\?projectId=proj-1"/);
    assert.match(open, /Alpha Project/);
    assert.doesNotMatch(open, /<(select)[^>]*>|<button[^>]*>[^<]*(Assign|Approve|Generate)/i);
    assert.doesNotMatch(open, /reviewer_name|responder_name/);
  });

  it("the matrix keeps its empty states: no comments, and no analysis cells without a ready insight", () => {
    const none = render(createElement(PermitDownstreamMatrixView, { permitNumber: "D1", rows: [], links: [] }));
    assert.match(none, /No review comments are stored for this permit\./);
    assert.doesNotMatch(none, /data-testid="permit-downstream-link"/);
    const shell = render(createElement(PermitDownstreamMatrixView, {
      permitNumber: "D2500488",
      rows: mapPermitDownstreamRows({ comments: detail().comments, responses: detail().responses, insights: [], inputHashes: new Map() }),
      links: [],
    }));
    assert.match(shell, /Provide setbacks/);
    assert.match(shell, /See sheet A-101/);
    assert.match(shell, /data-downstream-discipline=""/);
    assert.match(shell, /data-downstream-guidance=""/);
  });

  it("the button lives in the Linked projects box and is not gated on admin or edit rights (view-only users see it)", () => {
    const panel = src("ProjectPermitLinkPanel.tsx");
    const box = panel.slice(panel.indexOf("export function PermitProjectLinksPanel"));
    assert.match(box, /downstream\?: ReactNode/);
    assert.match(box, /<Panel title="Linked projects"[\s\S]*<PermitDownstreamDisclosure>\{downstream\}<\/PermitDownstreamDisclosure>[\s\S]*<\/Panel>/);
    assert.doesNotMatch(box.match(/\{downstream \?[^\n]*/)?.[0] ?? "", /isAdmin|canEdit/);
    const page = src("../../pages/permits/PermitDetailPage.tsx");
    assert.match(page, /<PermitProjectLinksPanel[\s\S]*downstream=\{[\s\S]*<PermitDownstreamMatrixView/);
    const downstream = src("PermitDownstreamMatrix.tsx");
    assert.doesNotMatch(downstream.slice(downstream.indexOf("export function PermitDownstreamDisclosureView")), /isAdmin|canEdit/);
  });

  it("renders the linked-projects panel and header actions passed in", () => {
    const html = render(createElement(PermitQueueDetailView, {
      detail: detail(), isAdmin: false,
      linksPanel: createElement("div", { "data-links": true }, "Linked projects"),
      actions: createElement("span", null, "EXPORT"),
    }));
    assert.match(html, /data-links/);
    assert.match(html, /EXPORT/);
  });

  it("has no state-changing portal controls on any tab", () => {
    for (const tab of ["tasks", "files", "status", "info", "reports", "reviews", "history", "diagnostics"] as const) {
      const html = render(createElement(PermitQueueDetailView, { detail: detail(), isAdmin: true, defaultTab: tab, onViewDocument: () => undefined, reportsActions: { exports: {}, onOpenFile: () => undefined, renderDetails: () => null } }));
      assert.doesNotMatch(html, MUTATION_CONTROL, `mutation control on ${tab}`);
    }
    const sources = ["PermitSectionViews.tsx", "PermitDownstreamMatrix.tsx", "PermitQueueDetailView.tsx", "../../pages/permits/PermitDetailPage.tsx", "../../pages/permits/PermitsPage.tsx"].map(src).join("\n");
    assert.doesNotMatch(sources, /\b(AcceptTask|ProcessTask|completeTask|uploadFile|saveResponse)\b|\.rpc\(|\.insert\(|\.update\(|\.upsert\(|\.delete\(/);
  });

  it("diagnostics render nothing for non-admins", () => {
    assert.equal(render(createElement(PermitDiagnosticsView, { isAdmin: false, detail: detail() })), "");
    const html = render(createElement(PermitDiagnosticsView, { isAdmin: true, detail: detail() }));
    for (const needle of ["run-9999-abcd", "snap-0001", "feedfacefeed", "TASK-777", "WF-555", "FILE-1", "p-1/files/FILE-1_A-101.pdf", "GetWorkflowInstanceStatusData"]) {
      assert.ok(html.includes(needle), `diagnostics missing ${needle}`);
    }
  });
});

describe("Permit Queue tabs", () => {
  it("Tasks lists portal tasks", () => {
    const html = render(createElement(TasksSectionView, { tasks: detail().tasks, state: ok("tasks") }));
    assert.match(html, /Resubmit plans/);
    assert.match(html, /Applicant/);
  });

  it("Status shows the portal status", () => {
    const d = detail();
    assert.match(render(createElement(StatusSectionView, { permit: d.permit, state: ok("status"), snapshots: d.snapshots })), /Resubmit/);
  });

  it("Files: a stored file gets a View action; others say why not; earlier versions are listed", () => {
    const html = render(createElement(FilesSectionView, {
      folders: [
        { id: "f1", portal_folder_id: "1", name: "Approved Drawings", download_permitted: true },
        { id: "f2", portal_folder_id: "2", name: "Architectural", parent_portal_folder_id: "1", download_permitted: true },
        { id: "f3", portal_folder_id: "3", name: "Correspondence", download_permitted: false },
      ],
      documents: [
        { id: "d1", portal_folder_id: "2", file_name: "A-101.pdf", version: 2, size_bytes: 1048576, page_count: 3, file_status: "Approved", uploaded_at: "2026-10-01T00:00:00Z", download_status: "stored", storage_path: "p/files/1_A-101.pdf", download_permitted: true },
        { id: "d0", portal_folder_id: "2", file_name: "A-101.pdf", version: 1, download_status: "not_requested", download_permitted: true },
        { id: "d2", portal_folder_id: "3", file_name: "Letter.pdf", version: 1, download_status: "not_permitted", download_permitted: false },
        { id: "d3", portal_folder_id: "2", file_name: "A-102.pdf", version: 1, download_status: "stored", storage_path: null, download_permitted: true },
      ],
      state: ok("files"),
      onViewDocument: () => undefined,
    }));
    assert.equal((html.match(/data-file-view/g) ?? []).length, 1);
    assert.match(html, /1 of 4 files can be opened/);
    assert.match(html, /Earlier versions \(1\)/);
    assert.match(html, /v2/);
    assert.match(html, /1\.0 MB/);
    assert.match(html, /Approved/);
    assert.match(html, /data-file-state="not_downloadable"/);
    assert.match(html, /Not downloadable on portal/);
    assert.match(html, /data-file-state="not_captured"/);
    assert.ok(html.indexOf("Approved Drawings") < html.indexOf("Architectural"), "child folder nested under parent");
    assert.doesNotMatch(html, /href=/);
    assert.doesNotMatch(html, /p\/files\/1_A-101/);
  });

  it("Files: a view-only folder whose files are all stored says so and never says Not downloadable", () => {
    const html = render(createElement(FilesSectionView, {
      folders: [{ id: "f1", portal_folder_id: "11", name: "Drawings", files_count: 3, download_permitted: false }],
      documents: [
        { id: "d1", portal_folder_id: "11", file_name: "A-101.pdf", version: 1, download_status: "stored", storage_path: "p/files/1", download_permitted: false },
        { id: "d2", portal_folder_id: "11", file_name: "A-102.pdf", version: 1, download_status: "stored", storage_path: "p/files/2", download_permitted: false },
        { id: "d3", portal_folder_id: "11", file_name: "A-102.pdf", version: 2, download_status: "stored", storage_path: "p/files/3", download_permitted: false },
      ],
      state: ok("files"),
      onViewDocument: () => undefined,
    }));
    assert.match(html, /View-only on portal · 3 of 3 stored/);
    assert.doesNotMatch(html, /Not downloadable/);
    assert.equal((html.match(/data-file-view/g) ?? []).length, 3);
  });

  it("Files: a view-only folder counts what is stored, and a file with no storage path still says Not downloadable", () => {
    const html = render(createElement(FilesSectionView, {
      folders: [{ id: "f1", portal_folder_id: "11", name: "Documents", files_count: 2, download_permitted: false }],
      documents: [
        { id: "d1", portal_folder_id: "11", file_name: "A.pdf", version: 1, download_status: "stored", storage_path: "p/files/1", download_permitted: false },
        { id: "d2", portal_folder_id: "11", file_name: "B.pdf", version: 1, download_status: "not_permitted", storage_path: null, download_permitted: false },
      ],
      state: ok("files"),
      onViewDocument: () => undefined,
    }));
    assert.match(html, /View-only on portal · 1 of 2 stored/);
    assert.match(html, /data-file-state="not_downloadable"/);
    assert.match(html, /Not downloadable on portal/);
  });

  it("Files: a downloadable folder gets no view-only badge", () => {
    const html = render(createElement(FilesSectionView, {
      folders: [{ id: "f1", portal_folder_id: "12", name: "Approved", files_count: 1, download_permitted: true }],
      documents: [{ id: "d1", portal_folder_id: "12", file_name: "A.pdf", version: 1, download_status: "stored", storage_path: "p/files/1", download_permitted: true }],
      state: ok("files"),
      onViewDocument: () => undefined,
    }));
    assert.doesNotMatch(html, /View-only on portal/);
    assert.doesNotMatch(html, /Not downloadable/);
  });

  it("Files: without a view handler a stored file shows no button", () => {
    const html = render(createElement(FilesSectionView, {
      folders: [], documents: [{ id: "d1", file_name: "A.pdf", download_status: "stored", storage_path: "p/x" }], state: ok("files"),
    }));
    assert.doesNotMatch(html, /data-file-view/);
    assert.match(html, /Stored/);
  });

  it("Reports: View only where an export is stored; pre-migration rows read as not captured", () => {
    const html = render(createElement(ReportsSectionView, {
      reports: [
        { id: "a", report_key: "14", name: "Review Comments", content_status: "captured", latest_content_id: "c1", content_captured_at: "2026-11-11T00:00:00Z" },
        { id: "b", report_key: "4", name: "Project Summary", content_status: "failed", content_error: "viewer postback refused" },
        { id: "p", report_key: "9", name: "COM_RES Application Form", content_status: "failed", content_error: "parameters_required:APNO" },
        { id: "c", report_key: "12", name: "Old schema row" },
      ],
      state: ok("reports"),
      actions: { exports: { c1: { pdf: "p/reports/14/a.pdf", excel: "" } }, onOpenFile: () => undefined, renderDetails: () => null },
    }));
    assert.equal((html.match(/data-report-view/g) ?? []).length, 1);
    assert.match(html, /data-report-state="captured"/);
    assert.match(html, /Capture failed/);
    assert.match(html, /Needs extra parameters \(APNO\)\. Not imported\./);
    assert.match(html, /data-report-parameters/);
    assert.match(html, /data-report-state="not_captured"/);
    assert.doesNotMatch(html, /Report contents have not been captured yet/);
    assert.doesNotMatch(html, /viewer postback refused/);
  });

  it("Reports: the content viewer shows rows, text and export buttons only when present", () => {
    const report = { name: "Review Comments" };
    const full = render(createElement(ReportContentBody, {
      report,
      content: { version: 2, captured_at: "2026-11-11T00:00:00Z", text_content: "Comment text body", structured_rows: [{ Discipline: "Zoning", Comment: "Setbacks" }], pdf_storage_path: "p/reports/14/a.pdf", excel_storage_path: null, content_sha256: "hidden-sha" },
      versions: [{ id: "1" }, { id: "2" }],
      onOpenFile: () => undefined,
    }));
    assert.match(full, /Version 2/);
    assert.match(full, /2 versions stored/);
    assert.match(full, /Discipline/);
    assert.match(full, /Setbacks/);
    assert.match(full, /Comment text body/);
    assert.match(full, /Open PDF/);
    assert.doesNotMatch(full, /Open Excel/);
    assert.doesNotMatch(full, /hidden-sha|p\/reports\/14/);
    assert.match(render(createElement(ReportContentBody, { report, content: null })), /not available/);
  });

  it("Reviews: cards grouped by cycle and department with threads", () => {
    const html = render(createElement(ReviewsSectionView, {
      comments: [
        { id: "1", portal_comment_key: "a", cycle: 2, department: "Zoning", ref_number: 1, status: "Unresolved", body: "Zoning comment" },
        { id: "2", portal_comment_key: "b", cycle: 2, department: "Fire", ref_number: 2, status: "Resolved", body: "Fire comment", reviewer_name: "SECRET PERSON" },
        { id: "3", portal_comment_key: "c", cycle: 1, department: "Zoning", ref_number: 1, status: "Resolved", body: "Old comment" },
      ],
      responses: [{ id: "r", comment_key: "a", seq: 1, responder_role: "Applicant", responder_name: "SECRET PERSON", body: "Applicant answer" }],
      state: ok("reviews"),
    }));
    assert.match(html, /data-review-cycle="2"/);
    assert.match(html, /data-review-department="Fire"/);
    assert.ok(html.indexOf('data-review-cycle="2"') < html.indexOf('data-review-cycle="1"'));
    assert.ok(html.indexOf('data-review-department="Fire"') < html.indexOf('data-review-department="Zoning"'));
    assert.match(html, /Applicant answer/);
    assert.match(html, /Discussion \(1\)/);
    assert.doesNotMatch(html, /SECRET PERSON/);
  });
});

describe("Permit Queue flag, nav and routes", () => {
  it("flag OFF shows the placeholder; ON shows the queue", () => {
    const queue = createElement("div", null, "REAL QUEUE");
    const off = render(createElement(PermitQueueGateView, { enabled: false, children: queue }));
    assert.match(off, /Coming soon/);
    assert.doesNotMatch(off, /REAL QUEUE/);
    assert.match(render(createElement(PermitQueueGateView, { enabled: true, children: queue })), /REAL QUEUE/);
  });

  it("nav has a real Permit Queue entry and no Permit Repository entry", () => {
    const nav = src("../layout/hybridNav.ts");
    assert.doesNotMatch(nav, /title: "Permit Repository"/);
    assert.doesNotMatch(nav, /href: "\/permits"/);
    const entry = nav.match(/\{\s*title: "Permit Queue",[\s\S]*?\}/)?.[0] ?? "";
    assert.match(entry, /href: "\/permit-queue"/);
    assert.doesNotMatch(entry, /comingSoon/);
  });

  it("routes: /permit-queue pages are gated; /permits and /permits/:id redirect", () => {
    const app = src("../../App.tsx");
    assert.match(app, /path="\/permit-queue" element=\{<PermitQueueGate><PermitsPage \/><\/PermitQueueGate>\}/);
    assert.match(app, /path="\/permit-queue\/:permitId" element=\{<PermitQueueGate><PermitDetailPage \/><\/PermitQueueGate>\}/);
    assert.match(app, /path="\/permits" element=\{<Navigate to="\/permit-queue" replace \/>\}/);
    assert.match(app, /path="\/permits\/:permitId" element=\{<LegacyPermitRedirect \/>\}/);
    assert.match(src("PermitQueueGate.tsx"), /<Navigate to=\{permitQueuePath\(permitId\)\} replace \/>/);
  });

  it("the queue pages keep the local inspection banner and admin export", () => {
    const list = src("../../pages/permits/PermitsPage.tsx");
    const page = src("../../pages/permits/PermitDetailPage.tsx");
    assert.match(list, /<LocalInspectionBanner \/>/);
    assert.match(list, /<DcZipExportButton \/>/);
    assert.match(page, /<LocalInspectionBanner \/>/);
    assert.match(page, /PermitJsonExportButton/);
    assert.match(page, /useRequireAdmin/);
    assert.doesNotMatch(page + list, /portal_credentials|credentialId/);
  });
});
