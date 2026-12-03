"use strict";

/**
 * Arlington adapter for the shared permit-sync worker.
 * Discovery is Accela My Records (Building and Zoning), not the ePlan project list.
 * One section that fails is stored as failed and does not clear the sections that were read.
 * Files are marked complete only when every page of every store was read, because a complete
 * file section removes portal rows that were not seen.
 */

const n = require("./normalize");
const { isProjectInfoDump, parseProjectInformation } = require("./parse");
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

function createArlingtonAdapter({ transport, catalog = null }) {
  if (!transport) throw new Error("transport is required");

  async function discover() {
    const saved = discoveryFromCheckpoint(catalog);
    if (saved) return saved;
    const records = [];
    const seen = new Set();
    const skipped = [];
    let portalTotal = 0;
    let pagesComplete = true;
    for (const module of n.MODULES) {
      const first = await transport.listRecords(module, 1);
      if (!first || !Array.isArray(first.rows) || !Number.isInteger(first.total)) {
        throw new PortalChangedError(`${module} listing has no rows or total`);
      }
      portalTotal += first.total;
      const pageSize = first.pageSize || first.rows.length || 10;
      const pages = Math.max(1, Math.ceil(first.total / pageSize));
      const rows = [...first.rows];
      for (let p = 2; p <= pages; p += 1) {
        const page = await transport.listRecords(module, p);
        rows.push(...((page && page.rows) || []));
      }
      if (rows.length !== first.total) pagesComplete = false;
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
          continue;
        }
        if (seen.has(rec.portal_record_id)) continue;
        seen.add(rec.portal_record_id);
        records.push(rec);
      }
    }
    return {
      records,
      expectedTotal: pagesComplete ? records.length : portalTotal,
      complete: pagesComplete,
      skipped,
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

    if (part.header && part.header.statusRaw) {
      sections.status = { status: "ok", sourceKind: "html", fields: n.statusFields({ ...part.header, module: part.module }), raw: { header: part.header } };
    } else {
      sections.status = { status: "failed", sourceKind: "html", error: "accela header status was not read" };
    }

    if (Array.isArray(part.info)) {
      const groups = [{ title: "Record Details", fields: part.info }];
      const infoErrors = [];
      let projectFields = part.projectInfo ? n.projectInfoFields(part.projectInfo.fields || []) : [];
      let mapped = n.infoFields(part.info.concat(projectFields));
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
        if (part.related.read === false || (!confirmedEmpty && rows.length === 0 && part.related.confirmedEmpty !== true)) {
          infoStatus = "partial";
          infoErrors.push(part.related.error || (part.related.read === false ? "related records were not opened" : "related records were not confirmed"));
        }
        for (const field of n.projectInfoFields(recovered)) {
          if (!projectFields.some((have) => have.label === field.label)) projectFields.push(field);
        }
      }
      if (projectFields.length) {
        groups.push({ title: "Project Information", fields: projectFields });
      } else if (part.projectInfo && part.projectInfo.read === false) {
        infoStatus = "partial";
        infoErrors.push(part.projectInfo.error || "project information was not opened");
      }
      mapped = n.infoFields(part.info.concat(projectFields));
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
        if (part.inspections.complete === false) {
          taskStatus = "partial";
          taskError = [taskError, part.inspections.error || "inspection pages were not all read"].filter(Boolean).join("; ");
        }
      }
      sections.workflows = {
        status: expanded ? "ok" : "partial",
        sourceKind: "html",
        tables: { permit_workflows: n.workflowItems(stages) },
        error: expanded ? undefined : "workflow stages were not fully expanded",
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
      sections.reviews = {
        status: part.reviews.complete === false ? "partial" : "ok",
        sourceKind: "html",
        tables: { permit_review_comments: items },
        expectedCounts: Number.isInteger(part.reviews.expected) ? { permit_review_comments: part.reviews.expected } : undefined,
        confirmedEmpty: items.length === 0 && part.reviews.complete !== false,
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
    return { sections };
  }

  return { key: ADAPTER_KEY, discover, fetchPermit };
}

module.exports = { createArlingtonAdapter, ADAPTER_KEY };
