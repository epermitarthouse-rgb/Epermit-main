"use strict";

/**
 * One ePlan file, in order, and the body is finished before this function returns:
 *   POST InvokeDownloadDocument   form: __RequestVerificationToken, plandocid
 *   POST PollDownloadDocument     form: __RequestVerificationToken, streamID
 *   GET  DocumentStream           no query, and only when the poll says this path and 100 percent
 *
 * A poll below 100 percent was not observed. The loop is only for a slow file.
 * The next file must not be prepared until this body has been read. The caller awaits this function.
 */

const { SafetyViolationError } = require("../../core/errors");
const { classifyPortalBody, isLoginPage } = require("./content");

const STREAM_PATH = "/PlanReviewIntegrated/Plan/DocumentStream";
const PREPARE_TIMEOUT_MS = 120000;

/**
 * One Invoke or Poll POST. ePlan keeps preparing a document after the client gives up, and that
 * work holds the ePlan session, so a slow prepare is given longer than Playwright's 30 second default.
 * A request error keeps only its first line: the Playwright call log can carry request headers.
 */
async function postPrepare(request, url, fields, timeoutMs = PREPARE_TIMEOUT_MS) {
  try {
    return await request.post(url, { form: fields, timeout: timeoutMs });
  } catch (err) {
    const first = String((err && err.message) || "").split("\n")[0];
    const step = /PollDownloadDocument/i.test(String(url)) ? "poll" : "invoke";
    if (/Timeout \d+ms exceeded/i.test(first)) {
      const timedOut = new Error(`eplan_prepare_timeout: ${step} did not answer within ${Math.round(timeoutMs / 1000)}s`);
      timedOut.code = "eplan_prepare_timeout";
      throw timedOut;
    }
    throw new Error(`eplan_${step}_request_failed: ${first.replace(/https?:\/\/\S+/g, "").slice(0, 160)}`);
  }
}

/**
 * A timed-out prepare is still running on the ePlan server. Reopening Plan Review behind it does not
 * load the frame, so that file waits for the next pass instead of being retried here.
 */
function retryEplanDownload(err, attempt) {
  if (attempt !== 0 || !err) return false;
  if (err.code === "eplan_prepare_timeout") return false;
  return /Timeout \d+ms exceeded/i.test(String(err.message)) || err.code === "portal_changed" || err.code === "transient";
}

/** What Plan Review / ePlan reports when the portal does not offer the document list for this record. */
const SECTION_UNAVAILABLE_STATES = new Set(["missing", "unavailable", "unused", "no_approved_sets"]);

/**
 * The portal did not offer this section. The stored file row is left as it is (nothing is recorded as a
 * failed attempt) and the section is looked at again on the next sync.
 */
function sectionUnavailableError(state) {
  const err = new Error(`portal_section_unavailable: ePlan documents are not offered by the portal (${String(state || "unknown")})`);
  err.code = "section_unavailable";
  return err;
}

/**
 * @param {{ postForm: Function, get: Function }} client
 * @param {{ plandocid: string, token: string, maxPolls?: number, pause?: Function }} input
 */
async function downloadEplanDocument(client, { plandocid, token, dest = null, maxPolls = 30, pause = async () => {} } = {}) {
  if (!/^\d{5,}$/.test(String(plandocid || ""))) throw new SafetyViolationError("ePlan download has no plandocid");
  if (!token) throw new SafetyViolationError("ePlan download has no verification token");
  const formToken = String(token);
  const id = String(plandocid);

  const invoke = await client.postForm("/PlanReviewIntegrated/Plan/InvokeDownloadDocument", {
    __RequestVerificationToken: formToken,
    plandocid: id,
  });
  const invoked = invoke && invoke.json;
  if (!invoked || invoked.ErrorMessage) {
    const err = new Error("eplan_invoke_failed");
    err.code = "portal_changed";
    throw err;
  }
  const streamID = invoked.StreamID;
  if (!streamID) {
    const err = new Error("eplan_invoke_missing_stream");
    err.code = "portal_changed";
    throw err;
  }

  let polled = null;
  for (let i = 0; i < maxPolls; i += 1) {
    const poll = await client.postForm("/PlanReviewIntegrated/Plan/PollDownloadDocument", {
      __RequestVerificationToken: formToken,
      streamID: String(streamID),
    });
    polled = poll && poll.json;
    if (Number(polled && polled.PercentComplete) >= 100) break;
    await pause(i);
  }
  if (Number(polled && polled.PercentComplete) < 100) {
    const err = new Error("eplan_poll_not_ready");
    err.code = "transient";
    throw err;
  }
  if (!polled || polled.URL !== STREAM_PATH) throw new SafetyViolationError("ePlan poll did not return DocumentStream");

  const file = await client.get(STREAM_PATH, { dest });
  const header = (file && file.header) || (file && file.buf);
  const size = Number(file && (file.size || (file.buf && file.buf.length))) || 0;
  const checked = classifyPortalBody({ header, size, contentType: file && file.contentType });
  if (!checked.ok) {
    const err = new Error(`eplan_body_${checked.error}`);
    err.code = checked.error === "html_instead_of_file" && isLoginPage(header) ? "session_ended" : "portal_changed";
    throw err;
  }
  return {
    buf: file.buf, path: file.path, header, sha256: file.sha256, size,
    contentType: checked.contentType, endpoint: "eplan_document_stream", bytes: size,
  };
}

module.exports = {
  downloadEplanDocument, postPrepare, retryEplanDownload, sectionUnavailableError, SECTION_UNAVAILABLE_STATES,
  STREAM_PATH, PREPARE_TIMEOUT_MS,
};
