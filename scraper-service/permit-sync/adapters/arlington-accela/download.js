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

module.exports = { downloadEplanDocument, STREAM_PATH };
