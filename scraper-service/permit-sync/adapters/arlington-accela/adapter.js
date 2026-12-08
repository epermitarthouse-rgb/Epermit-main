"use strict";

/**
 * Arlington adapter for the shared permit-sync worker.
 * Discovery is Accela My Records (Building and Zoning), not the ePlan project list.
 * One section that fails is stored as failed and does not clear the sections that were read.
 * Files are marked complete only when every page of every store was read, because a complete
 * file section removes portal rows that were not seen.
 */

const n = require("./normalize");
const { isProjectInfoDump, parseProjectInformation, inspectionsComplete } = require("./parse");
const { discoveryFromCheckpoint } = require("./resume");
const { PortalChangedError } = require("../../core/errors");

const ADAPTER_KEY = n.ADAPTER_KEY;

function short(err) {
  return String((err && err.code) || "error") + ": " + String((err && err.message) || "").slice(0, 180);
}

function guardOrThrow(err) {
  if (err && (err.code === "safety_violation" || err.code === "session_ended" || err.code === "rate_limited")) throw err;
}

function failed(sourceKind, err) {
  return { status: "failed", sourceKind, error: short(err) };
}

/** A listing problem that may be temporary (page did not load, wrong range). Session, rate-limit and guard errors are not. */
function listingProblem(err) {
  const code = err && err.code;
  return !code || code === "portal_changed" || code === "transient";
}

function moduleOf(portalRecordId) {
  const at = String(portalRecordId).lastIndexOf("|");
  return at >= 0 ? String(portalRecordId).slice(at + 1) : "";
}

/**
 * @param {object} opts
 * @param {object} opts.transport
 * @param {object|null} [opts.catalog] a saved inventory to reuse as-is, without listing My Records (targeted retries)
 * @param {{ checkpoint?: object|null, knownIds?: () => Promise<Set<string>> }|null} [opts.baseline] what the account
 *   already holds, used only when listing: saved records stand in for a section that could not be read, and a listing
 *   that is missing any known permit is flagged incomplete so nothing is removed on its word.
 */
function createArlingtonAdapter({ transport, catalog = null, baseline = null }) {
  if (!transport) throw new Error("transport is required");

  async function discover() {
    const saved = discoveryFromCheckpoint(catalog);
    if (saved) return saved;
    const savedInventory = discoveryFromCheckpoint(baseline && baseline.checkpoint);
    const records = [];
    const seen = new Set();
    const skipped = [];
    const reasons = [];
    const failedModules = new Set();
    let firstError = null;
    let listedModules = 0;
    let portalTotal = 0;
    for (const module of n.MODULES) {
      let first;
      try {
        first = await transport.listRecords(module, 1);
        if (!first || !Array.isArray(first.rows) || !Number.isInteger(first.total)) {
          throw new PortalChangedError(`${module} listing has no rows or total`);
        }
      } catch (err) {
        if (!listingProblem(err)) throw err;
        firstError = firstError || err;
        failedModules.add(module);
        reasons.push(`${module} listing failed: ${short(err)}`);
        continue;
      }
      listedModules += 1;
      portalTotal += first.total;
      const pageSize = first.pageSize || first.rows.length || 10;
      const pages = Math.max(1, Math.ceil(first.total / pageSize));
      const rows = [...first.rows];
      for (let p = 2; p <= pages; p += 1) {
        try {
          const page = await transport.listRecords(module, p);
          rows.push(...((page && page.rows) || []));
        } catch (err) {
          if (!listingProblem(err)) throw err;
          failedModules.add(module);
          reasons.push(`${module} page ${p} failed: ${short(err)}`);
          break;
        }
      }
      if (!failedModules.has(module) && rows.length !== first.total) {
        failedModules.add(module);
        reasons.push(`${module} read ${rows.length} of ${first.total} rows`);
      }
      for (const row of rows) {
        if (row.draft || !row.cap1) {
          skipped.push(row.permitNumber || "draft");
          continue;
        }
        let rec;
        try {
          rec = n.discoveryRecord({ ...row, module: row.module || module });
        } catch (_) {
          skipped.push(row.permitNumber || null);
          failedModules.add(module);
          reasons.push(`${module} row ${row.permitNumber || "?"} could not be identified`);
          continue;
        }
        if (seen.has(rec.portal_record_id)) continue;
        seen.add(rec.portal_record_id);
        records.push(rec);
      }
    }

    // Nothing could be listed at all: no new permits can be found, so there is nothing to apply.
    if (listedModules === 0) {
      if (!savedInventory) throw firstError;
      // The saved inventory still drives the incremental pass; the run records that it was not a fresh listing.
      return {
        records: savedInventory.records,
        expectedTotal: savedInventory.expectedTotal,
        complete: false,
        skipped: [],
        reasons,
        fallback: true,
      };
    }

    // A section that could not be fully read keeps its saved permits in this run's incremental pass.
    if (savedInventory && failedModules.size) {
      for (const rec of savedInventory.records) {
        if (failedModules.has(moduleOf(rec.portal_record_id)) && !seen.has(rec.portal_record_id)) {
          seen.add(rec.portal_record_id);
          records.push(rec);
        }
      }
    }

    // Any permit the account already holds that this listing lacks: a short or glitched listing never removes it.
    const known = new Set(savedInventory ? savedInventory.records.map((r) => r.portal_record_id) : []);
    if (baseline && typeof baseline.knownIds === "function") {
      try {
        for (const id of await baseline.knownIds()) known.add(String(id));
      } catch (err) {
        failedModules.add("baseline");
        reasons.push(`stored permits could not be checked: ${short(err)}`);
      }
    }
    const missing = [...known].filter((id) => !seen.has(id));
    if (missing.length) reasons.push(`${missing.length} stored permit(s) were not in the listing`);

    const complete = failedModules.size === 0 && missing.length === 0;
    return {
      records,
      expectedTotal: complete ? records.length : portalTotal,
      complete,
      skipped,
      reasons,
      fallback: false,
    };
  }

  async function fetchPermit(record) {
    const sections = {};
    let data;
    try {
      data = await transport.readPermit(record);
    } catch (err) {
      guardOrThrow(err);
      const fail = failed("html", err);
      return {
        sections: {
          status: fail, info: fail, reviews: fail, tasks: fail, workflows: fail, files: fail,
          reports: fail,
        },
      };
    }
    const part = data || {};
    let relatedForNavigation = part.related;

    if (part.header && part.header.statusRaw) {
      sections.status = { status: "ok", sourceKind: "html", fields: n.statusFields({ ...part.header, module: part.module }), raw: { header: { ...part.header, module: part.module || null } } };
    } else {
      sections.status = { status: "failed", sourceKind: "html", error: "accela header status was not read" };
    }

    if (Array.isArray(part.info)) {
      const groups = [{ title: "Record Details", fields: part.info }];
      const infoErrors = [];
      let projectFields = part.projectInfo ? n.projectInfoFields(part.projectInfo.fields || []) : [];
      const headerTitle = part.header && part.header.title ? String(part.header.title).trim() : null;
      const withTitle = (fields) => (fields.title || !headerTitle ? fields : { ...fields, title: headerTitle });
      let mapped = withTitle(n.infoFields(part.info.concat(projectFields)));
      let infoStatus = mapped.address ? "ok" : "partial";
      if (!mapped.address) infoErrors.push("work location was not read");
      if (part.related) {
        const self = String((record && record.portal_record_id) || "");
        const selfNumber = String((record && (record.permit_number || (record.fields && record.fields.permit_number))) || "");
        const recovered = [];
        const rows = [];
        for (const row of (Array.isArray(part.related.rows) ? part.related.rows : [])) {
          if (!row) continue;
          if (selfNumber && row.permitNumber === selfNumber) continue;
          const selfCap = row.cap1 && row.cap3 && `${row.cap1}-${row.cap2}-${row.cap3}|${row.module || ""}` === self;
          if (selfCap) continue;
          if (isProjectInfoDump(row.recordType) || isProjectInfoDump(row.permitNumber)) {
            if (isProjectInfoDump(row.recordType)) recovered.push(...parseProjectInformation(row.recordType));
            if (row.cap1 && row.cap3 && row.permitNumber && !isProjectInfoDump(row.permitNumber)) {
              rows.push({ ...row, recordType: null });
            }
            continue;
          }
          rows.push(row);
        }
        const confirmedEmpty = part.related.confirmedEmpty === true && rows.length === 0;
        groups.push({ title: "Related Records", rows, confirmedEmpty });
        relatedForNavigation = { ...part.related, rows, confirmedEmpty };
        if (part.related.read === false || (!confirmedEmpty && rows.length === 0 && part.related.confirmedEmpty !== true)) {
          infoStatus = "partial";
          infoErrors.push(part.related.error || (part.related.read === false ? "related records were not opened" : "related records were not confirmed"));
        }
        for (const field of n.projectInfoFields(recovered)) {
          if (!projectFields.some((have) => have.label === field.label)) projectFields.push(field);
        }
      }
      const planReviewState = part.portal && part.portal.planReview ? part.portal.planReview.state : null;
      const eplanPortalWall = planReviewState === "unavailable" || planReviewState === "missing";
      if (projectFields.length) {
        groups.push({ title: "Project Information", fields: projectFields });
      } else if (part.projectInfo && part.projectInfo.read === false && !eplanPortalWall) {
        infoStatus = "partial";
        infoErrors.push(part.projectInfo.error || "project information was not opened");
      }
      mapped = withTitle(n.infoFields(part.info.concat(projectFields)));
      if (mapped.address) {
        const nextErrors = infoErrors.filter((item) => item !== "work location was not read");
        infoErrors.length = 0;
        infoErrors.push(...nextErrors);
        if (!infoErrors.length) infoStatus = "ok";
      } else if (!infoErrors.includes("work location was not read")) {
        infoStatus = "partial";
        infoErrors.push("work location was not read");
      }
      sections.info = {
        status: infoStatus,
        sourceKind: "html",
        fields: mapped,
        confirmedEmpty: infoStatus === "ok" && part.info.length === 0,
        error: infoErrors.length ? infoErrors.join("; ") : undefined,
        raw: { portalFields: part.info, groups },
      };
    } else {
      sections.info = { status: "failed", sourceKind: "html", error: "record details were not read" };
    }

    const stages = part.workflow && part.workflow.stages;
    if (part.workflow && part.workflow.recognized && Array.isArray(stages)) {
      let tasks = n.taskItems(stages);
      const expanded = part.workflow.expanded !== false;
      let taskStatus = expanded ? "ok" : "partial";
      let taskError = expanded ? undefined : "workflow children were not all expanded";
      if (part.inspections && part.inspections.read === false) {
        taskStatus = "partial";
        taskError = [taskError, part.inspections.error || "inspections were not opened"].filter(Boolean).join("; ");
      } else if (part.inspections && Array.isArray(part.inspections.rows)) {
        tasks = tasks.concat(n.inspectionItems(part.inspections.rows));
        const expected = part.inspections.expected;
        const rowsEnough = Number.isInteger(expected) ? inspectionsComplete(part.inspections.rows, expected) : false;
        if (part.inspections.complete === false && !rowsEnough) {
          taskStatus = "partial";
          taskError = [taskError, part.inspections.error || "inspection pages were not all read"].filter(Boolean).join("; ");
        }
      }
      // Review Status & History belongs to Plan Review. A permit whose Plan Review did not open keeps what was stored.
      const history = part.reviewHistory;
      const workflowItems = n.workflowItems(stages);
      let workflowStatus = expanded ? "ok" : "partial";
      let workflowError = expanded ? undefined : "workflow stages were not fully expanded";
      if (history && history.read === true && Array.isArray(history.rows)) {
        workflowItems.push(...n.reviewHistoryItems(history.rows));
      } else if (history && history.read === false) {
        workflowStatus = "partial";
        workflowError = [workflowError, history.error || "review status and history was not read"].filter(Boolean).join("; ");
      }
      sections.workflows = {
        status: workflowStatus,
        sourceKind: "html",
        tables: { permit_workflows: workflowItems },
        error: workflowError,
        raw: { stages: stages.map((s) => s.name) },
      };
      sections.tasks = {
        status: taskStatus,
        sourceKind: "html",
        tables: { permit_tasks: tasks },
        expectedCounts: taskStatus === "ok" ? { permit_tasks: tasks.length } : undefined,
        error: taskError,
        confirmedEmpty: taskStatus === "ok" && tasks.length === 0,
      };
    } else {
      sections.workflows = { status: "failed", sourceKind: "html", error: "processing status was not recognized" };
      sections.tasks = { status: "failed", sourceKind: "html", error: "processing status was not recognized" };
    }

    if (part.reviews && part.reviews.present === false) {
      sections.reviews = { status: "absent", sourceKind: "html", confirmedEmpty: true };
    } else if (part.reviews && Array.isArray(part.reviews.rows)) {
      const items = n.reviewItems(part.reviews.rows);
      const incomplete = part.reviews.complete === false;
      sections.reviews = {
        status: incomplete ? "partial" : "ok",
        sourceKind: "html",
        tables: { permit_review_comments: items },
        expectedCounts: Number.isInteger(part.reviews.expected) ? { permit_review_comments: part.reviews.expected } : undefined,
        error: incomplete ? (part.reviews.error || undefined) : undefined,
        confirmedEmpty: items.length === 0 && !incomplete,
      };
    } else {
      sections.reviews = { status: "failed", sourceKind: "html", error: "review comments were not read" };
    }

    const files = part.files || {};
    const listed = Array.isArray(files.documents) ? files.documents : [];
    if (!files.read) {
      sections.files = { status: "failed", sourceKind: "html", error: files.error || "files were not read" };
    } else {
      let built;
      try {
        built = n.fileItems({ folders: files.folders || [], documents: listed });
      } catch (err) {
        guardOrThrow(err);
        sections.files = failed("html", err);
        built = null;
      }
      if (built) {
        const complete = files.complete === true;
        sections.files = {
          status: complete ? "ok" : "partial",
          sourceKind: "html",
          tables: { permit_document_folders: built.folders, permit_documents: built.documents },
          expectedCounts: complete && Number.isInteger(files.expectedDocuments) ? { permit_documents: files.expectedDocuments } : undefined,
          error: complete ? undefined : (files.error || "a document page or folder was not fully read"),
          confirmedEmpty: complete && built.documents.length === 0,
        };
      }
    }

    sections.reports = { status: "absent", sourceKind: "html", confirmedEmpty: true };

    // The Permit Queue record page reads its navigation from the status snapshot.
    const navigation = sections.status.status === "ok" ? n.portalNavigation({ ...part, related: relatedForNavigation }) : null;
    if (navigation) sections.status.raw.navigation = navigation;
    return { sections };
  }

  return { key: ADAPTER_KEY, discover, fetchPermit };
}

module.exports = { createArlingtonAdapter, ADAPTER_KEY };
