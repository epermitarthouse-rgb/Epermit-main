"use strict";

/**
 * Stores every Arlington file the portal allows, one at a time.
 * There is no file-count cap and no size cap. Each file is recorded as soon as it is stored, so a
 * stopped job resumes at the next file that is not already stored. A login page restores the
 * session by failing the job; one bad file does not drop the rest.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const policy = require("../../deep/policy");
const { fileDigest } = require("../../deep/repo");
const { ShutdownError, LeaseLostError } = require("../../core/errors");
const { classifyPortalBody, isLoginPage } = require("./content");

function createArlingtonFileCapture({ transport, repo, storage, env = process.env }) {
  return async function afterPermit({ record, result, job, signal, heartbeat, progress }) {
    const metrics = {
      files_downloaded: 0, files_unchanged: 0, files_failed: 0, files_invalid: 0,
      files_deferred: 0, files_pending: 0, files_failed_open: 0, bytes_downloaded: 0,
    };
    const permitId = result && result.permit_id;
    if (env.PERMIT_SYNC_ARLINGTON_SKIP_FILE_CAPTURE === "true" || (job && job.options && job.options.skip_file_capture === true)) return metrics;
    if (!permitId || !repo || !storage || !transport || typeof transport.downloadDocument !== "function") return metrics;
    if (signal && signal.aborted) throw new ShutdownError();
    if (typeof transport.focusRecord === "function") await transport.focusRecord(record);

    const docs = await repo.documents(permitId);
    const gate = policy.buildFileGate(docs, {
      limits: { maxFileBytes: Number.POSITIVE_INFINITY, maxAttempts: policy.captureLimits(env, job && job.options).maxAttempts },
    });
    for (const doc of docs) {
      if (signal && signal.aborted) throw new ShutdownError();
      if (typeof heartbeat === "function") {
        const beat = await heartbeat();
        if (beat === false) throw new LeaseLostError();
      }
      if (!doc || doc.download_permitted !== true) continue;
      const decision = gate(doc.portal_file_id);
      if (!decision.download) {
        if (String(decision.reason || "").startsWith("retry_")) metrics.files_failed_open += 1;
        continue;
      }
      if (typeof progress === "function") await progress({ phase: "downloading_files", message: doc.file_name || doc.portal_file_id });
      const local = path.join(os.tmpdir(), `arlington-${String(doc.portal_file_id).replace(/[^A-Za-z0-9]+/g, "_").slice(0, 80)}`);
      try {
        const body = await transport.downloadDocument(doc, { dest: local, signal });
        if (body && body.buf && !body.path) fs.writeFileSync(local, body.buf);
        const saved = body && body.path ? body.path : local;
        const digest = body && body.sha256 ? { sha256: body.sha256, size: body.size, path: saved } : fileDigest(saved);
        const header = (body && body.header) || (body && body.buf) || fs.readFileSync(saved).subarray(0, 512);
        const size = Number((body && body.size) || digest.size) || 0;
        const checked = classifyPortalBody({ header, size, contentType: body && body.contentType, fileName: doc.file_name });
        if (!checked.ok) {
          if (checked.error === "html_instead_of_file" && isLoginPage(header)) {
            const err = new Error("portal session ended");
            err.code = "session_ended";
            throw err;
          }
          await repo.recordDocument({
            documentId: doc.id, status: "failed", accessPath: "download", error: `invalid_content: ${checked.error}`,
            sourceEndpoint: (body && body.endpoint) || "arlington", runId: job && job.id,
          });
          metrics.files_failed += 1;
          metrics.files_invalid += 1;
          metrics.files_failed_open += 1;
          continue;
        }
        const objectPath = policy.documentPath(permitId, doc.portal_file_id, doc.file_name || "file");
        const ref = await storage.put(objectPath, { buf: digest.buf, path: digest.path || saved, sha256: digest.sha256, size }, checked.contentType);
        const recorded = await repo.recordDocument({
          documentId: doc.id, status: "stored", accessPath: "download", storagePath: ref.path, sha256: ref.sha256,
          size: ref.size, contentType: checked.contentType, sourceEndpoint: (body && body.endpoint) || "arlington",
          isRendition: false, sizeMatchesPortal: null, runId: job && job.id,
        });
        metrics.bytes_downloaded += ref.size || 0;
        if (recorded === "stored") metrics.files_downloaded += 1;
        else metrics.files_unchanged += 1;
      } catch (err) {
        if (err && (err.code === "safety_violation" || err.code === "session_ended" || err.code === "rate_limited" || err instanceof ShutdownError || err instanceof LeaseLostError)) throw err;
        await repo.recordDocument({
          documentId: doc.id, status: "failed", accessPath: "download",
          error: String((err && err.message) || "download_failed").slice(0, 300),
          sourceEndpoint: "arlington", runId: job && job.id,
        });
        metrics.files_failed += 1;
        metrics.files_failed_open += 1;
      } finally {
        fs.rmSync(local, { force: true });
      }
    }
    return metrics;
  };
}

module.exports = { createArlingtonFileCapture };
