"use strict";

/**
 * Arlington Accela + ePlan → the same permit tables DC, Montgomery, and Prince George's use.
 * Official status is the Accela header only. ePlan status, a workflow child, and a review
 * decision never become the permit status. File identity is the store plus the portal id
 * (plandocid or the attachment event target), never the generated download filename.
 */

const { keyedItem } = require("../../core/canonical");
const { accelaDate, dateForKind } = require("./dates");
const { MENU_VALUE } = require("./parse");

const ADAPTER_KEY = "arlington-accela";
const JURISDICTION = "Arlington County";
const MODULES = Object.freeze(["Building", "Zoning"]);

const STATUS_MAP = Object.freeze({
  finaled: "finaled",
  "issued awaiting insp": "issued",
  "issued awaiting inspection": "issued",
  issued: "issued",
  expired: "expired",
  withdrawn: "withdrawn",
  approved: "approved",
  "awaiting final inspection": "inspection",
  "awaiting inspection": "inspection",
});

function str(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s || null;
}

function mapStatus(raw) {
  const s = str(raw);
  if (!s) return null;
  const key = s.toLowerCase().replace(/\s+/g, " ");
  if (STATUS_MAP[key]) return STATUS_MAP[key];
  if (/^issued\b/.test(key)) return "issued";
  return "other";
}

function portalRecordId(row) {
  const cap1 = str(row.cap1);
  const cap2 = str(row.cap2);
  const cap3 = str(row.cap3);
  const module = str(row.module);
  if (!cap1 || !cap2 || !cap3 || !module) return null;
  return `${cap1}-${cap2}-${cap3}|${module}`;
}

function parsePortalRecordId(id) {
  const m = /^([A-Za-z0-9]{4,12})-([A-Za-z0-9]{4,12})-([A-Za-z0-9]{4,12})\|([A-Za-z][A-Za-z ]{0,40})$/.exec(String(id || ""));
  if (!m) return null;
  return { cap1: m[1], cap2: m[2], cap3: m[3], module: m[4] };
}

function normalizePermitNumber(v) {
  const s = str(v);
  return s ? s.toUpperCase().replace(/[^A-Z0-9]/g, "") : null;
}

function discoveryRecord(row) {
  const id = portalRecordId(row);
  if (!id) throw new Error(`record ${row.permitNumber || "?"} has no cap id and module`);
  if (row.draft || /\d{2}TMP-/i.test(String(row.permitNumber || ""))) throw new Error("draft");
  return {
    portal_record_id: id,
    fields: {
      jurisdiction: JURISDICTION,
      permit_number: str(row.permitNumber),
      permit_number_normalized: normalizePermitNumber(row.permitNumber),
      status: mapStatus(row.statusRaw),
      status_raw: str(row.statusRaw),
      description: str(row.description),
      address: str(row.address),
    },
  };
}

/** Accela header only. */
function statusFields(header) {
  const h = header || {};
  const number = str(h.permitNumber);
  return {
    status: mapStatus(h.statusRaw),
    status_raw: str(h.statusRaw),
    review_type: str(h.reviewType),
    ...(str(h.title) ? { title: str(h.title) } : {}),
    project_end_date: accelaDate(h.expirationRaw),
    ...(number ? {
      permit_number: number,
      permit_number_normalized: normalizePermitNumber(number),
    } : {}),
    summary: {
      source: "accela_header",
      module: str(h.module),
      title: str(h.title),
      expiration: accelaDate(h.expirationRaw),
    },
  };
}

function infoFields(rows) {
  const byLabel = new Map((rows || []).filter((r) => r && r.label && !/phone|e-?mail|fax/i.test(r.label)).map((r) => [r.label.toLowerCase(), str(r.value)]));
  const pick = (...labels) => {
    for (const label of labels) {
      const v = byLabel.get(label.toLowerCase());
      if (v) return v;
    }
    return null;
  };
  const address = pick("Address", "Project Address", "Work Location");
  const menuDescription = MENU_VALUE;
  const description = ["Description", "Project Description", "Work Description", "Plan Review Project Name"]
    .map((label) => byLabel.get(label.toLowerCase()))
    .find((value) => value && !menuDescription.test(value)) || null;
  return {
    address: address && /\b(?:BLVD|ST|AVE|RD|DR|WAY|LN|CT|PL|PKWY|ROAD|STREET|DRIVE|BOULEVARD)\b/i.test(address) ? address : null,
    description,
    title: pick("Record Type", "Application Name", "Project Name"),
    owner_org: pick("Owner", "Owner Name"),
    contact_org: pick("Licensed Professional", "Contractor"),
  };
}

function workflowItems(stages) {
  return (stages || []).map((stage) => keyedItem(stage.name, {
    name: str(stage.name),
    subtype: "Processing Status",
    state: stage.previouslyActive ? "Previously active" : stage.complete ? "Complete" : "Listed",
    current_activity: stage.previouslyActive ? "Previously active" : stage.complete ? "Complete" : null,
    coordinator_group: null,
  }));
}

function taskItems(stages) {
  const out = [];
  for (const stage of stages || []) {
    for (const child of stage.children || []) {
      const due = accelaDate(child.dueRaw);
      out.push(keyedItem([stage.name, child.status, child.statusDateRaw || "", child.index].join("|"), {
        workflow_portal_id: str(stage.name),
        name: str(child.status) || str(stage.name),
        group_name: str(child.assignee),
        status: str(child.status),
        due_at: due,
        started_at: accelaDate(child.statusDateRaw),
      }));
    }
  }
  return out;
}

function inspectionItems(rows) {
  return (rows || []).map((row, index) => keyedItem(row.inspectionId ? `Inspections|${row.inspectionId}` : ["Inspections", row.name, row.status, row.dateRaw || "", index].join("|"), {
    workflow_portal_id: "Inspections",
    name: str(row.name),
    group_name: "Inspection",
    status: str(row.status || row.result),
    started_at: accelaDate(row.dateRaw),
    due_at: null,
  }));
}

/** ePlan project fields keep their names, except a status, which is not the Accela record status. */
function projectInfoFields(rows) {
  return (rows || []).filter((row) => row && row.label && !/phone|e-?mail|fax/i.test(row.label)).map((row) => (
    /status/i.test(row.label) ? { label: `ePlan ${row.label.replace(/:$/, "")}`, value: str(row.value) } : { label: row.label, value: str(row.value) }
  )).filter((row) => row.value);
}

function cycleNumber(row) {
  const n = Number(row && row.cycle);
  return row && row.cycle !== null && row.cycle !== undefined && row.cycle !== "" && Number.isFinite(n) ? n : -1;
}

/**
 * One row per comment number: the table stores a comment once per permit, and the ePlan markup or
 * the comments API can list the same number twice (a nested row, a later cycle). The latest cycle
 * wins; empty fields are filled from the other rows, and distinct body text is kept.
 */
function mergeReviewRows(rows) {
  const byId = new Map();
  for (const row of rows || []) {
    if (!row || row.id === null || row.id === undefined || String(row.id) === "") continue;
    const id = String(row.id);
    const prev = byId.get(id);
    if (!prev) { byId.set(id, { ...row, id }); continue; }
    const [primary, other] = cycleNumber(row) > cycleNumber(prev) ? [{ ...row, id }, prev] : [prev, row];
    const merged = { ...primary };
    for (const [k, v] of Object.entries(other)) {
      if ((merged[k] === null || merged[k] === undefined || merged[k] === "") && v !== null && v !== undefined && v !== "") merged[k] = v;
    }
    const a = str(primary.body);
    const b = str(other.body);
    if (a && b && !a.includes(b)) merged.body = b.includes(a) ? b : `${a}\n${b}`;
    byId.set(id, merged);
  }
  return [...byId.values()];
}

/** The portal's own review status. A VOID comment is VOID, not "VOID Open". */
function reviewStatus(value) {
  const s = str(value);
  if (!s) return null;
  return /^void\b/i.test(s) ? "VOID" : s;
}

function reviewCycle(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(/\d+/.exec(String(value)) ? /\d+/.exec(String(value))[0] : NaN);
  return Number.isFinite(n) ? n : null;
}

function reviewItems(rows) {
  return mergeReviewRows(rows).map((row) => keyedItem(row.id, {
    ref_number: null,
    department: str(row.department) || "Review Comments",
    reviewer_name: null,
    reviewer_role: null,
    cycle: reviewCycle(row.cycle),
    status: reviewStatus(row.status),
    comment_type: str(row.id),
    body: str(row.body),
    file_name: str(row.fileName),
    reviewed_at: accelaDate(row.reviewedRaw),
    source_kind: "html",
  }));
}

const HISTORY_SUBTYPE = "Review Status & History";

/**
 * Review Status & History rows, kept as permit_workflows rows (subtype "Review Status & History"):
 * name and coordinator_group are the review group, state is the decision, version_num is the cycle,
 * started_at and completed_at are the cycle dates, and version_title is the cycle's own status.
 */
function reviewHistoryItems(rows) {
  const seen = new Map();
  const out = [];
  for (const row of rows || []) {
    if (!row || !str(row.group)) continue;
    const base = `${HISTORY_SUBTYPE}|${row.cycle}|${str(row.group)}|${str(row.decision) || ""}`;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    out.push(keyedItem(`${base}|${n}`, {
      name: str(row.group),
      subtype: HISTORY_SUBTYPE,
      state: str(row.decision),
      current_activity: Array.isArray(row.extra) && row.extra.length ? row.extra.join(" · ") : null,
      coordinator_group: str(row.group),
      version_num: Number.isInteger(row.cycle) ? row.cycle : null,
      version_title: str(row.cycleStatus),
      started_at: accelaDate(row.startRaw),
      completed_at: accelaDate(row.endRaw),
    }));
  }
  return out;
}

function sizeBytes(text) {
  const s = str(text);
  if (!s) return null;
  const plain = /^(\d[\d,]*)$/.exec(s);
  if (plain) return Number(plain[1].replace(/,/g, ""));
  const unit = /^([\d.]+)\s*([KMG]B)$/i.exec(s);
  if (!unit) return null;
  const n = Number(unit[1]);
  const scale = { KB: 1024, MB: 1024 * 1024, GB: 1024 * 1024 * 1024 }[unit[2].toUpperCase()];
  return Number.isFinite(n) && scale ? Math.round(n * scale) : null;
}

/**
 * @param {{ folders?: Array<object>, documents?: Array<object> }} input
 * A document without a Download control is kept and is not downloadable.
 */
function fileItems(input) {
  const folders = [];
  const documents = [];
  for (const folder of (input && input.folders) || []) {
    folders.push(keyedItem(folder.key, {
      name: str(folder.name),
      parent_portal_folder_id: str(folder.parent),
      files_count: Number.isInteger(folder.filesCount) ? folder.filesCount : null,
      download_permitted: folder.downloadable === true ? true : folder.downloadable === false ? false : null,
    }));
  }
  for (const doc of (input && input.documents) || []) {
    const key = str(doc.portalFileId);
    if (!key) throw new Error("arlington file has no portal id");
    documents.push(keyedItem(key, {
      version: Number.isInteger(doc.revision) ? doc.revision : null,
      portal_folder_id: str(doc.folderKey),
      folder_name: str(doc.folderName),
      file_name: str(doc.name),
      original_file_name: str(doc.name),
      file_status: str(doc.kind),
      size_bytes: Number.isInteger(doc.sizeBytes) ? doc.sizeBytes : sizeBytes(doc.sizeText),
      uploaded_at: dateForKind(doc.rawDate, doc.dateKind),
      download_permitted: doc.downloadable === true,
    }));
  }
  return { folders, documents };
}

/**
 * The record sections the portal offered on this read, for the record page navigation.
 *   available     offered and read
 *   empty         offered, and the portal said it lists nothing
 *   unavailable   the portal does not offer it for this record
 *   inaccessible  offered, but it did not open on this read
 *   not_captured  this read does not say either way
 * Returns null when the transport reported no navigation facts (nothing is recorded, nothing is assumed).
 * @param {object} part transport readPermit result; part.related holds the rows kept for Related Records
 */
function portalNavigation(part) {
  const p = part || {};
  const portal = p.portal;
  if (!portal || typeof portal !== "object") return null;
  const sections = {};
  const put = (key, state, extra) => { sections[key] = { state, ...(extra || {}) }; };

  put("record_details", Array.isArray(p.info) && p.info.length ? "available" : "not_captured");

  const workflow = p.workflow;
  if (workflow && workflow.recognized && Array.isArray(workflow.stages)) {
    put("processing_status", workflow.stages.length ? "available" : "empty", { count: workflow.stages.length });
  } else {
    put("processing_status", "inaccessible");
  }

  const related = p.related;
  const relatedRows = related && Array.isArray(related.rows) ? related.rows.length : 0;
  if (!related || related.read === false) put("related_records", "inaccessible");
  else if (relatedRows) put("related_records", "available", { count: relatedRows });
  else put("related_records", related.confirmedEmpty === true ? "empty" : "not_captured");

  const attachments = portal.attachments;
  if (attachments && typeof attachments === "object") {
    if (attachments.opened !== true) put("attachments", "inaccessible");
    else if (attachments.count > 0) put("attachments", "available", { count: attachments.count });
    else put("attachments", attachments.confirmedEmpty === true ? "empty" : "not_captured");
  }

  const inspections = p.inspections;
  const inspectionCount = inspections && Array.isArray(inspections.rows) ? inspections.rows.length : 0;
  if (!inspections || inspections.read === false) put("inspections", "inaccessible");
  else if (inspectionCount) put("inspections", "available", { count: inspectionCount });
  else put("inspections", inspections.expected === 0 ? "empty" : "not_captured");

  const payments = portal.payments;
  if (payments && payments.offered === true) put("payments", "not_captured");
  else if (payments && payments.offered === false) put("payments", "unavailable");

  const plan = portal.planReview;
  const planState = plan && typeof plan.state === "string" ? plan.state : null;
  if (planState === "open") put("plan_review", "available", Number.isInteger(plan.documents) ? { count: plan.documents } : undefined);
  else if (planState === "no_approved_sets") put("plan_review", "empty", { reason: "The portal Plan Review has no approved plan sets." });
  else if (planState === "unused") put("plan_review", "unavailable", { reason: "The portal says this record does not use Plan Review." });
  else if (planState === "missing") put("plan_review", "unavailable", { reason: "The record page shows no Plan Review tab." });
  else if (planState === "gateway") put("plan_review", "inaccessible", { reason: "Plan Review timed out on the portal (gateway timeout)." });
  else if (planState === "unavailable") put("plan_review", "inaccessible", { reason: "Plan Review could not complete the request on the portal." });

  return { version: 1, sections };
}

module.exports = {
  ADAPTER_KEY,
  JURISDICTION,
  MODULES,
  portalNavigation,
  mapStatus,
  portalRecordId,
  parsePortalRecordId,
  discoveryRecord,
  statusFields,
  infoFields,
  workflowItems,
  taskItems,
  inspectionItems,
  projectInfoFields,
  reviewItems,
  reviewHistoryItems,
  HISTORY_SUBTYPE,
  fileItems,
  sizeBytes,
};
