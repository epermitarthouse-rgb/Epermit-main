"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { describe, before, after } = test;
const { chromium } = require("playwright");
const assert = require("node:assert/strict");

const { accelaDate, eplanGridDate } = require("../permit-sync/adapters/arlington-accela/dates");
const { decideRequest } = require("../permit-sync/adapters/arlington-accela/guard");
const { downloadEplanDocument, postPrepare, retryEplanDownload, sectionUnavailableError, SECTION_UNAVAILABLE_STATES, PREPARE_TIMEOUT_MS } = require("../permit-sync/adapters/arlington-accela/download");
const parse = require("../permit-sync/adapters/arlington-accela/parse");
const norm = require("../permit-sync/adapters/arlington-accela/normalize");
const { createArlingtonAdapter } = require("../permit-sync/adapters/arlington-accela/adapter");
const { createArlingtonFileCapture } = require("../permit-sync/adapters/arlington-accela/capture");
const { createArlingtonLiveTransport, expandProcessingStages } = require("../permit-sync/adapters/arlington-accela/live-transport");
const { classifyPortalBody, attachmentFileUrl, attachmentPostUrl, attachmentListState, attachmentFrameAccepted, linkIsActionable, browserActionable } = require("../permit-sync/adapters/arlington-accela/content");
const { buildBatch } = require("../permit-sync/core/ingest");
const { keyedItem } = require("../permit-sync/core/canonical");
const { jobScope } = require("../permit-sync/core/worker");
const { downloadDecision } = require("../permit-sync/core/downloads");
const { ShutdownError, LeaseLostError } = require("../permit-sync/core/errors");
const policy = require("../permit-sync/deep/policy");
const worker = require("../permit-sync/worker-entry");
const lock = require("../lib/dc-credential-lock");

const PDF = Buffer.from("%PDF-1.4\n%arlington\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

test("Arlington dates keep each portal's order and drop the placeholder due date", () => {
  assert.equal(accelaDate("04/07/2026"), "2026-04-07");
  assert.equal(eplanGridDate("04/07/2026"), "2026-07-04");
  assert.equal(accelaDate("11/16/2026"), "2026-11-16");
  assert.equal(eplanGridDate("24/07/2026"), "2026-07-24");
  assert.equal(accelaDate("12/31/9999"), null);
  assert.equal(eplanGridDate("31/12/9999"), null);
  assert.equal(eplanGridDate("31/12/2026"), "2026-12-31");
  assert.equal(eplanGridDate("32/13/2026"), null);
});

test("Arlington request guard allows the verified reads and refuses mutating actions", () => {
  assert.equal(decideRequest({ method: "GET", url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/MyRecordsCap.aspx" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/MyRecordsCap.aspx", body: "__EVENTTARGET=ctl00%24PlaceHolderMain%24CapList2%24gdvPermitList%24ctl13%24ctl03" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://aca-prod.accela.com/ARLINGTONCO/FileUpload/AttachmentsList.aspx", body: "__EVENTTARGET=ctl00%24lnkFileName" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/InvokeDownloadDocument" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/PollDownloadDocument" }).allowed, true);
  assert.equal(decideRequest({ method: "GET", url: "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/DocumentStream" }).allowed, true);
  assert.equal(decideRequest({ method: "GET", url: "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/DocumentStream?id=1" }).allowed, false);
  for (const url of [
    "https://aca-prod.accela.com/ARLINGTONCO/Logout.aspx",
    "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/SignIn/SignOut",
    "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/QueryProject/abc",
    "https://washington-dc-us.avolvecloud.com/Project/Index",
  ]) assert.equal(decideRequest({ method: "GET", url }).allowed, false, url);
  assert.equal(decideRequest({ method: "POST", url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/MyRecordsCap.aspx", body: "__EVENTTARGET=gdvPermitListtop4btnAddCollection" }).allowed, false);
  assert.equal(decideRequest({ method: "POST", url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/CapDetail.aspx", body: "__EVENTTARGET=btnRenewalStatus" }).allowed, false);
  assert.equal(decideRequest({ method: "POST", url: "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/Upload" }).allowed, false);
  assert.equal(decideRequest({ method: "GET", url: "https://performance.radar.cloudflare.com/beacon" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://performance.radar.cloudflare.com/beacon" }).allowed, true);
  assert.equal(decideRequest({ method: "GET", url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform" }).allowed, true);
  assert.equal(decideRequest({ method: "GET", url: "https://aca-prod.accela.com/cdn-cgi/challenge-platform/scripts/jsd/main.js" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://aca-prod.accela.com/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1" }).allowed, true);
  assert.equal(decideRequest({ method: "POST", url: "https://aca-prod.accela.com/OTHERAGENCY/Cap/CapDetail.aspx" }).allowed, false);
});

test("ePlan download waits for percent 100, then reads DocumentStream once", async () => {
  const calls = [];
  let open = 0;
  const client = {
    async postForm(path, fields) {
      open += 1;
      assert.equal(open, 1);
      calls.push(path);
      open -= 1;
      if (path.endsWith("InvokeDownloadDocument")) {
        assert.equal(fields.plandocid, "2831043");
        assert.ok(fields.__RequestVerificationToken);
        return { json: { StreamID: "stream-1", ErrorMessage: null } };
      }
      const percent = calls.filter((c) => c.endsWith("PollDownloadDocument")).length === 1 ? 40 : 100;
      assert.equal(fields.streamID, "stream-1");
      return { json: { URL: percent === 100 ? "/PlanReviewIntegrated/Plan/DocumentStream" : "", PercentComplete: percent } };
    },
    async get(path) {
      open += 1;
      assert.equal(open, 1);
      calls.push(path);
      open -= 1;
      return { contentType: "application/pdf", buf: PDF };
    },
  };
  const body = await downloadEplanDocument(client, { plandocid: "2831043", token: "t", pause: async () => {} });
  assert.equal(body.bytes, PDF.length);
  assert.deepEqual(calls, [
    "/PlanReviewIntegrated/Plan/InvokeDownloadDocument",
    "/PlanReviewIntegrated/Plan/PollDownloadDocument",
    "/PlanReviewIntegrated/Plan/PollDownloadDocument",
    "/PlanReviewIntegrated/Plan/DocumentStream",
  ]);
  await assert.rejects(downloadEplanDocument({
    postForm: async () => ({ json: { ErrorMessage: "no", StreamID: null } }),
    get: async () => { throw new Error("stream should not be requested"); },
  }, { plandocid: "2831043", token: "t" }), /eplan_invoke_failed/);
});

test("a slow ePlan prepare gets a long timeout, a clean error, and no reopen retry behind it", async () => {
  const seen = [];
  const ok = await postPrepare({
    async post(url, opts) {
      seen.push(opts.timeout);
      return { status: () => 200, url };
    },
  }, "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/InvokeDownloadDocument", { plandocid: "1366240" });
  assert.equal(ok.status(), 200);
  assert.deepEqual(seen, [PREPARE_TIMEOUT_MS]);
  assert.ok(PREPARE_TIMEOUT_MS > 30000);

  const playwrightTimeout = {
    async post() {
      throw new Error("apiRequestContext.post: Timeout 120000ms exceeded.\nCall log:\n  - → POST https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/PollDownloadDocument\n    - cookie: secret=1");
    },
  };
  const timedOut = await postPrepare(playwrightTimeout, "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/PollDownloadDocument", {}).catch((err) => err);
  assert.equal(timedOut.code, "eplan_prepare_timeout");
  assert.equal(timedOut.message, "eplan_prepare_timeout: poll did not answer within 120s");
  assert.equal(retryEplanDownload(timedOut, 0), false);

  const network = await postPrepare({
    async post() { throw new Error("apiRequestContext.post: read ECONNRESET https://prd-ermsaccela-az.arlingtonva.us/x\nCall log:\n    - cookie: secret=1"); },
  }, "https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan/InvokeDownloadDocument", {}).catch((err) => err);
  assert.match(network.message, /^eplan_invoke_request_failed: /);
  assert.equal(/cookie|secret|https?:/i.test(network.message), false);

  const stale = Object.assign(new Error("eplan_invoke_failed"), { code: "portal_changed" });
  assert.equal(retryEplanDownload(stale, 0), true);
  assert.equal(retryEplanDownload(stale, 1), false);
  assert.equal(retryEplanDownload(Object.assign(new Error("eplan_poll_not_ready"), { code: "transient" }), 0), true);
  assert.equal(retryEplanDownload(new Error("page.goto: Timeout 45000ms exceeded."), 0), true);

  const transport = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.match(transport, /postPrepare\(page\.request, /);
  assert.equal(/page\.request\.post\(/.test(transport), false);
  assert.match(transport, /retryEplanDownload\(err, attempt\)/);
});

test("My Records skips drafts and ePlan plandocid comes from the Download input name", () => {
  const html = `
    <div>Showing 1-2 of 2</div>
    <table>
      <tr><td><a href="/ARLINGTONCO/Cap/CapDetail.aspx?Module=Building&amp;capID1=26REC&amp;capID2=00000&amp;capID3=009BF&amp;agencyCode=ARLINGTONCO">CTBO26-01812</a></td><td>Finaled</td></tr>
      <tr><td>26TMP-0016161</td><td><a href="javascript:__doPostBack('btnStatus','')">Resume Application</a></td></tr>
    </table>`;
  const listed = parse.parseMyRecords(html, "Building");
  assert.equal(listed.total, 2);
  assert.equal(listed.rows[0].draft, false);
  assert.equal(listed.rows[0].cap3, "009BF");
  assert.equal(listed.rows[1].draft, true);

  const docs = parse.parseEplanDocuments(`
    <table>
      <tr><td>Review Results Letter 7/24/2026</td><td>24/07/2026</td><td><input title="Download" name="2831043"></td></tr>
      <tr><td>Approved Plan Set 7/24/2026</td><td>24/07/2026</td><td><input class="img-button docaction" name="2831042" title="Download"></td></tr>
      <tr><td>CO_Commercial_Report_20261116_161308.pdf</td><td>11/16/2026</td><td><input title="Delete" name="999999"></td></tr>
      <tr><td>"+discipline+"</td><td>Loading...</td></tr>
      <tr><td>" + fileName + "</td><td>"+data['doctype']+"</td></tr>
      <tr><td>Building Permit</td><td>Plan Documents</td></tr>
      <tr><td>Civil Engineering Project</td></tr>
      <tr><td>Land Disturbing Activity Permit</td></tr>
      <tr><td>No supporting documents have been uploaded for this project.</td></tr>
      <tr><td>Review Cycle All 1: 14/05/2026 - 01/06/2026 (Closed)</td></tr>
    </table>`);
  assert.equal(docs.length, 3);
  assert.equal(docs[0].plandocid, "2831043");
  assert.equal(docs[0].downloadable, true);
  assert.equal(docs[1].plandocid, "2831042");
  assert.equal(docs[1].name, "Approved Plan Set 7/24/2026");
  assert.equal(docs[2].plandocid, null);
  assert.equal(docs[2].downloadable, false);
  const project = parse.parseProjectInformation("Project Information Project ID CTBO26-01812 Accela CAP ID 26REC-00000-009BF Review Type 12 Plan Review Project Name Interior alteration Address 4300 WILSON BLVD CPHD Case # <none>");
  assert.equal(project.find((field) => field.label === "Plan Review Project Name").value, "Interior alteration");
});

test("processing status maps placeholder due dates to empty and keeps the stage", () => {
  const parsed = parse.parseProcessingStatus(`
    <div>Plan Review Previously Active
      <table><tr><td>Revisions Required</td><td>OnBase Plan Review</td><td>04/24/2026</td><td>12/31/9999</td></tr></table>
    </div>
    <div>Final Review</div>`);
  assert.equal(parsed.recognized, true);
  assert.equal(parsed.stages[0].previouslyActive, true);
  const tasks = norm.taskItems(parsed.stages);
  assert.equal(tasks[0].fields.due_at, null);
  assert.equal(tasks[0].fields.started_at, "2026-04-24");
  assert.equal(tasks[0].fields.workflow_portal_id, "Plan Review");
  assert.equal(norm.statusFields({ statusRaw: "Finaled" }).status, "finaled");
  assert.equal(norm.statusFields({ statusRaw: "Issued Awaiting Insp" }).status, "issued");
  const numbered = norm.statusFields({ statusRaw: "Issued Awaiting Insp", permitNumber: "B2201003" });
  assert.equal(numbered.permit_number, "B2201003");
  assert.equal(numbered.permit_number_normalized, "B2201003");
  assert.equal(norm.statusFields({ statusRaw: "Issued", permitNumber: "LDAP23-00156-REN4" }).permit_number_normalized, "LDAP2300156REN4");
  assert.equal("permit_number" in norm.statusFields({ statusRaw: "Finaled" }), false);
  const menu = parse.parseProcessingStatus(`<a>Inspections</a><div>Inspection</div><a>Plan Review</a><div>Plan Review</div>`);
  assert.deepEqual(menu.stages.map((stage) => stage.name), ["Inspection", "Plan Review"]);
  const inspections = parse.parseInspections(`
    <table>
      <tr><td>My Account</td><td>|</td></tr>
      <tr><td>C: Framing</td><td>Approved</td><td>09/18/2026</td></tr>
    </table>`);
  assert.equal(inspections.length, 1);
  assert.equal(inspections[0].name, "C: Framing");
  assert.equal(inspections[0].status, "Approved");
  const nested = parse.parseInfoFields(`<div>Work Location</div><script>var searchWaterMark = 'Search...'; function ctl00_PlaceHolderMain_shWorkLocation_Keydown(event){}</script><div>4300 WILSON BLVD #220</div><div>Owner</div><div>NDH II POINT LLC</div>`);
  assert.equal(nested.find((field) => field.label === "Work Location").value, "4300 WILSON BLVD #220");
  assert.equal(nested.find((field) => field.label === "Owner").value, "NDH II POINT LLC");
  assert.equal(norm.infoFields(nested).address, "4300 WILSON BLVD #220");
  const menuDescription = parse.parseInfoFields(`<div>Project Description</div><div>Payments, Fees</div><div>Work Location</div><div>4300 WILSON BLVD 220</div>`);
  assert.equal(menuDescription.some((field) => field.label === "Project Description"), false);
  assert.equal(norm.infoFields([
    { label: "Work Location", value: "4300 WILSON BLVD #220" },
    { label: "Description", value: "Processing Status, Related Records" },
    { label: "Plan Review Project Name", value: "Interior alteration" },
  ]).description, "Interior alteration");
  assert.equal(norm.infoFields([
    { label: "Description", value: "Payments, Fees" },
    { label: "Plan Review Project Name", value: "4300 WILSON BLVD 220" },
  ]).description, "4300 WILSON BLVD 220");
  const numeric = parse.parseProcessingStatus(`<div>Plan Review<table><tr><td>775853</td><td>04/24/2026</td></tr><tr><td>Revisions Required</td><td>05/01/2026</td></tr></table></div>`);
  assert.deepEqual(numeric.stages[0].children.map((child) => child.status), ["Revisions Required"]);
  const history = parse.parseProcessingStatus(`
    <div>Completeness Check
      Additional Information Required OnBase Plan Review 04/24/2026 12/31/9999
      Accepted Fees Due 05/14/2026 12/31/9999
      <table><tr><td>$122.40</td><td>04/24/2026</td></tr></table>
    </div>
    <div>Plan Review
      Revisions Required 06/01/2026 12/31/9999
      Approved C. Framing (34252958) Result by: Inspector on 09/18/2026
    </div>
    <div>Final Review</div>`);
  assert.deepEqual(history.stages[0].children.map((child) => child.status), ["Additional Information Required", "Accepted Fees Due"]);
  assert.equal(history.stages[0].children[0].assignee, "OnBase Plan Review");
  const afterDate = parse.parseProcessingStatus(`<div>Plan Review Revisions Required 06/02/2026 OnBase Plan Review</div>`);
  assert.equal(afterDate.stages[0].children[0].assignee, "OnBase Plan Review");
  const person = parse.parseProcessingStatus(`<div>Plan Review<table><tr><td>Approved</td><td>04/24/2026</td><td>Jane Smith</td></tr></table></div>`);
  assert.equal(person.stages[0].children[0].assignee, null);
  const renewal = parse.parseRecordHeader("<h1>Record LDAP23-00156-REN4:</h1><div>Record Status: Issued</div><div>Related Expired</div>");
  assert.equal(renewal.permitNumber, "LDAP23-00156-REN4");
  assert.equal(renewal.statusRaw, "Issued");
  const legacy = parse.parseRecordHeader("<h1>Record B2201028:</h1><div>Record Status: Finaled</div><div>Expiration Date: 12/07/2025</div>");
  assert.equal(legacy.permitNumber, "B2201028");
  assert.equal(legacy.statusRaw, "Finaled");
  const listedSuffix = parse.parseMyRecords(`<table><tr><td><a href="/ARLINGTONCO/Cap/CapDetail.aspx?Module=Building&amp;capID1=26REC&amp;capID2=00000&amp;capID3=00GD6">LDAP23-00156-REN4</a></td><td>Issued</td></tr></table>`, "Building");
  assert.equal(listedSuffix.rows[0].permitNumber, "LDAP23-00156-REN4");
  assert.equal(listedSuffix.rows[0].draft, false);
  const submitted = parse.parseProcessingStatus("<div>Application Submittal Due on 07/16/2026, assigned to TBD Marked as Submitted on 07/16/2026 by Accela Administrator</div><div>Issuance</div>");
  assert.equal(submitted.recognized, true);
  assert.equal(submitted.stages[0].children[0].status, "Submitted");
  assert.equal(submitted.stages[0].children[0].dueRaw, "07/16/2026");
  assert.equal(submitted.stages[0].children[0].statusDateRaw, "07/16/2026");
  assert.equal(submitted.stages[0].children[0].assignee, null);
  assert.equal(parse.eplanPageState("<div>This record does not use plan review.</div>"), "unused");
  assert.equal(parse.eplanPageState("<div>Unable to complete server request to ViewDocuments</div>"), "unavailable");
  const sameNumber = [
    norm.discoveryRecord({ permitNumber: "LDAP23-00156", cap1: "26REC", cap2: "00000", cap3: "00GD6", module: "Building", statusRaw: "Expired" }),
    norm.discoveryRecord({ permitNumber: "LDAP23-00156", cap1: "25REC", cap2: "00000", cap3: "00Q95", module: "Building", statusRaw: "Expired" }),
  ];
  assert.equal(sameNumber[0].fields.permit_number, sameNumber[1].fields.permit_number);
  assert.notEqual(sameNumber[0].portal_record_id, sameNumber[1].portal_record_id);
  assert.equal(attachmentFileUrl(`<script>window.open('/ARLINGTONCO/Report/ShowReport.aspx?report=1')</script>`, "https://aca-prod.accela.com/ARLINGTONCO/FileUpload/AttachmentsList.aspx"), "https://aca-prod.accela.com/ARLINGTONCO/Report/ShowReport.aspx?report=1");
  assert.equal(attachmentFileUrl(`<a href="/ARLINGTONCO/Logout.aspx">Logout</a>`, "https://aca-prod.accela.com/ARLINGTONCO/FileUpload/AttachmentsList.aspx"), null);
  const frameUrl = "https://aca-prod.accela.com/ARLINGTONCO/FileUpload/AttachmentsList.aspx?Module=Building&capID1=24REC&capID2=00000&capID3=0004Q";
  assert.equal(attachmentPostUrl(frameUrl, "AttachmentsList.aspx"), frameUrl);
  assert.equal(attachmentPostUrl(frameUrl, ""), frameUrl);
  assert.equal(attachmentPostUrl(frameUrl, "AttachmentsList.aspx?Module=Building&capID1=24REC&capID2=00000&capID3=0004Q"), frameUrl);
  assert.equal(attachmentPostUrl("https://aca-prod.accela.com/ARLINGTONCO/Cap/CapDetail.aspx", "AttachmentsList.aspx"), null);
  assert.equal(attachmentPostUrl(frameUrl, "https://example.test/ARLINGTONCO/FileUpload/AttachmentsList.aspx"), null);
  assert.deepEqual(history.stages[1].children.map((child) => child.status), ["Revisions Required"]);
  const cancel = parse.parseInspections("Approved - 4 Cancel - 1 <tr><td>Cancel</td><td>Add</td></tr> Approved C. Framing (34252958) Result by: Inspector on 09/18/2026 Cancel C. Final (34299147) Result by: Inspector on 11/03/2026");
  assert.equal(cancel.length, 2);
  assert.equal(cancel[1].status, "Cancelled");
  assert.equal(cancel[1].name, "C. Final");
  assert.equal(cancel[1].inspectionId, "34299147");
  assert.equal(JSON.stringify(cancel).includes("\"Add\""), false);
  assert.equal(JSON.stringify(cancel).includes("Inspector"), false);
  const comments = parse.parseReviewComments("CB-1 Building A.1 The guardrail is missing Resolved CB-10 Zoning S.1 VOID Open");
  assert.deepEqual(comments.map((row) => row.id), ["CB-1", "CB-10"]);
});

test("a review comment number listed twice becomes one keyed row, so the batch is not rejected", () => {
  const rows = parse.parseReviewComments(
    "<table><tr><td>CTBO-39084 Cycle 1 Provide the egress plan Open</td></tr>"
    + "<tr><td>CTBO-39084 Cycle 2 Provide the egress plan Resolved</td></tr>"
    + "<tr><td>CTBO-39085 Cycle 1 Label the stair Open</td></tr>"
    + "<tr><td>RW-3329 Right of way permit required Open</td></tr>"
    + "<tr><td>RW-3329 Right of way permit required Open</td></tr></table>",
  );
  assert.equal(rows.length, 5);
  const items = norm.reviewItems(rows);
  assert.deepEqual(items.map((item) => item.key), ["CTBO-39084", "CTBO-39085", "RW-3329"]);
  const first = items[0].fields;
  assert.equal(first.status, "Resolved");
  assert.equal(first.cycle, 2);
  assert.match(first.body, /Cycle 2/);
  assert.match(first.body, /Cycle 1/);
  assert.equal(items[2].fields.body, "RW-3329 Right of way permit required Open");
  const merged = norm.reviewItems([
    { id: "RW-1", status: null, body: "RW-1 Provide survey", department: null },
    { id: "RW-1", status: "Open", body: "RW-1 Provide survey and plat", department: "Zoning" },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].fields.status, "Open");
  assert.equal(merged[0].fields.department, "Zoning");
  assert.equal(merged[0].fields.body, "RW-1 Provide survey and plat");
});

test("an attachment list is ready only when the iframe is visible and a filename link is visible", () => {
  const href = "https://aca-prod.accela.com/ARLINGTONCO/FileUpload/AttachmentsList.aspx?Module=Building&capID1=22BG2&capID2=00000&capID3=01J2C";
  const hiddenMarkup = attachmentListState({
    href,
    action: "AttachmentsList.aspx",
    links: [{ href: "javascript:__doPostBack('ctl00$lnkFileName','')", visible: false }],
    emptyText: "",
  });
  assert.equal(hiddenMarkup.ready, false);
  assert.equal(hiddenMarkup.reason, "list");
  assert.equal(attachmentFrameAccepted({ frameVisible: true, list: hiddenMarkup }), false);
  const visible = attachmentListState({
    href,
    action: "AttachmentsList.aspx",
    links: [{ href: "javascript:__doPostBack('ctl00$lnkFileName','')", visible: true }],
    emptyText: "",
  });
  assert.equal(visible.ready, true);
  assert.equal(visible.links.length, 1);
  assert.equal(attachmentFrameAccepted({ frameVisible: false, list: visible }), false);
  assert.equal(attachmentFrameAccepted({ frameVisible: true, list: visible }), true);
  const empty = attachmentListState({ href, action: "AttachmentsList.aspx", links: [], emptyText: "No records found." });
  assert.equal(empty.ready, true);
  assert.equal(empty.empty, true);
  assert.equal(attachmentFrameAccepted({ frameVisible: true, list: empty }), true);
  const rect = { width: 80, height: 16, top: 20, left: 10, bottom: 36, right: 90 };
  const viewport = { width: 800, height: 600 };
  const shown = { display: "block", visibility: "visible", opacity: "1" };
  assert.equal(linkIsActionable({ chain: [shown, shown], rect, viewport }), true);
  assert.equal(linkIsActionable({ chain: [shown, { display: "block", visibility: "hidden", opacity: "1" }], rect, viewport }), false);
  assert.equal(linkIsActionable({ chain: [shown, { display: "none", visibility: "visible", opacity: "1" }], rect, viewport }), false);
  assert.equal(linkIsActionable({ chain: [shown, { display: "block", visibility: "visible", opacity: "0" }], rect, viewport }), false);
  assert.equal(linkIsActionable({ chain: [shown], rect: { width: 80, height: 16, top: 700, left: 10, bottom: 716, right: 90 }, viewport }), false);
  assert.equal(linkIsActionable({ chain: [shown], rect: { width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10 }, viewport, minWidth: 40, minHeight: 40 }), false);
  assert.match(browserActionable.toString(), /scrollIntoView/);
  assert.match(browserActionable.toString(), /visibility === "hidden"/);
  assert.equal(browserActionable.toString().includes("__doPostBack"), false);
  const transport = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.equal(transport.includes('SessionEndedError("ePlan frame is not open")'), false);
  assert.equal(transport.includes('new PortalChangedError("ePlan frame is not open")'), true);
  assert.match(transport, /link\.click\(\{ timeout: 8000, noWaitAfter: true \}\)/);
  const loggedOut = attachmentListState({
    href,
    action: "AttachmentsList.aspx?action=logout",
    links: [{ href: "javascript:__doPostBack('ctl00$lnkFileName','')", visible: true }],
  });
  assert.equal(loggedOut.ready, false);
  assert.equal(loggedOut.reason, "form");
});

function recordPage(module, total, rows) {
  return { rows, total, pageSize: 10 };
}

test("discovery walks every page, and a failed section does not clear the sections that were read", async () => {
  const calls = [];
  const transport = {
    async listRecords(module, page) {
      calls.push(`${module}:${page}`);
      if (module === "Building" && page === 1) {
        return recordPage(module, 12, [
          { permitNumber: "CTBO26-01812", module, cap1: "26REC", cap2: "00000", cap3: "009BF", statusRaw: "Finaled", draft: false },
          { permitNumber: "26TMP-0000001", module, draft: true },
        ]);
      }
      if (module === "Building") {
        return recordPage(module, 12, Array.from({ length: 8 }, (_, i) => ({
          permitNumber: `CTBO26-0000${i}`, module, cap1: "26REC", cap2: "00000", cap3: `009B${i}`, statusRaw: "Finaled", draft: false,
        })));
      }
      return recordPage(module, 1, [
        { permitNumber: "COFO26-00417", module: "Zoning", cap1: "26REC", cap2: "00000", cap3: "00DW4", statusRaw: "Finaled", draft: false },
      ]);
    },
    async readPermit() {
      return {
        header: { statusRaw: "Finaled", expirationRaw: "05/03/2027", reviewType: "116" },
        info: [{ label: "Address", value: "4300 WILSON BLVD 220" }, { label: "Owner", value: "NDH II POINT LLC" }, { label: "Email", value: "hidden@example.com" }],
        workflow: { recognized: true, expanded: true, stages: [{ name: "Inspection", previouslyActive: false, children: [] }] },
        reviews: { present: true, complete: true, rows: [{ id: "CB-1", status: "Accepted", body: "Accepted is a review decision", cycle: 2 }] },
        files: {
          read: true, complete: false, error: "attachment pages were not all read",
          folders: [{ key: "eplan:approved", name: "Approved Documents", parent: "eplan" }],
          documents: [
            { portalFileId: "eplan:2831043", folderKey: "eplan:approved", folderName: "Approved Documents", name: "Review Results Letter 7/24/2026", rawDate: "24/07/2026", dateKind: "eplan-grid", downloadable: true },
            { portalFileId: "eplan-listed:supporting:0:report.pdf", folderKey: "eplan:plans:supporting", folderName: "Supporting Documents", name: "report.pdf", rawDate: "11/16/2026", dateKind: "accela", downloadable: false },
          ],
        },
      };
    },
  };
  const adapter = createArlingtonAdapter({ transport });
  const discovered = await adapter.discover();
  assert.deepEqual(calls, ["Building:1", "Building:2", "Zoning:1"]);
  assert.equal(discovered.complete, false);
  assert.ok(discovered.records.some((r) => r.portal_record_id === "26REC-00000-009BF|Building"));
  assert.equal(discovered.records.some((r) => String(r.fields.permit_number).includes("TMP")), false);

  const { sections } = await adapter.fetchPermit(discovered.records[0]);
  assert.equal(sections.status.fields.status, "finaled");
  assert.equal(sections.status.fields.status_raw, "Finaled");
  assert.equal(sections.reviews.tables.permit_review_comments[0].fields.status, "Accepted");
  assert.notEqual(sections.status.fields.status, "approved");
  assert.equal(sections.files.status, "partial");
  assert.equal(sections.files.tables.permit_documents[0].key, "eplan:2831043");
  assert.equal(sections.files.tables.permit_documents[0].fields.uploaded_at, "2026-07-24");
  assert.equal(sections.files.tables.permit_documents[1].fields.uploaded_at, "2026-11-16");
  assert.equal(sections.files.tables.permit_documents[1].fields.download_permitted, false);
  assert.equal(sections.reports.status, "absent");
  assert.equal(sections.info.fields.owner_org, "NDH II POINT LLC");
  assert.equal(sections.info.fields.address, "4300 WILSON BLVD 220");
  const failed = buildBatch({
    adapterKey: "arlington-accela", portalRecordId: "26REC-00000-009BF|Building",
    sections: { files: { status: "failed", sourceKind: "html", error: "eplan_gateway_timeout", tables: { permit_documents: [{ key: "gone", hash: "x", fields: {} }] } } },
  });
  assert.deepEqual(failed.batch.sections.files.tables, {});
});

test("Arlington records the sections the portal offered on each read, apart from what was empty or did not open", () => {
  assert.equal(norm.portalNavigation({ header: { statusRaw: "Issued" } }), null);
  const read = (planReview, over = {}) => norm.portalNavigation({
    info: [{ label: "Work Location", value: "4834 LANGSTON BLVD" }],
    workflow: { recognized: true, stages: [{ name: "Plan Review" }] },
    related: { read: true, rows: [], confirmedEmpty: true },
    inspections: { read: true, rows: [], expected: null },
    portal: { attachments: { opened: true, count: 3, confirmedEmpty: false }, payments: { offered: true }, planReview },
    ...over,
  }).sections;
  const unused = read({ state: "unused", documents: 0 });
  assert.equal(unused.plan_review.state, "unavailable");
  assert.match(unused.plan_review.reason, /does not use Plan Review/);
  assert.equal(unused.record_details.state, "available");
  assert.equal(unused.processing_status.state, "available");
  assert.equal(unused.related_records.state, "empty");
  assert.equal(unused.attachments.state, "available");
  assert.equal(unused.attachments.count, 3);
  assert.equal(unused.inspections.state, "not_captured");
  assert.equal(unused.payments.state, "not_captured");
  assert.equal(read({ state: "missing" }).plan_review.state, "unavailable");
  assert.equal(read({ state: "open", documents: 12 }).plan_review.state, "available");
  assert.equal(read({ state: "open", documents: 12 }).plan_review.count, 12);
  assert.equal(read({ state: "gateway" }).plan_review.state, "inaccessible");
  assert.equal(read({ state: "unavailable" }).plan_review.state, "inaccessible");
  assert.equal(read({ state: "no_approved_sets" }).plan_review.state, "empty");
  const closed = read({ state: "open", documents: 0 }, {
    related: { read: false, rows: [], confirmedEmpty: false },
    inspections: { read: true, rows: [], expected: 0 },
    workflow: { recognized: false, stages: [] },
    portal: { attachments: { opened: false, count: 0 }, payments: { offered: null }, planReview: { state: "open", documents: 0 } },
  });
  assert.equal(closed.related_records.state, "inaccessible");
  assert.equal(closed.inspections.state, "empty");
  assert.equal(closed.processing_status.state, "inaccessible");
  assert.equal(closed.attachments.state, "inaccessible");
  assert.equal(closed.payments, undefined, "a Payments tab that was not seen is not called unavailable");
  const none = read({ state: "open" }, { portal: { attachments: { opened: true, count: 0, confirmedEmpty: true }, planReview: { state: "open" } } });
  assert.equal(none.attachments.state, "empty");
  assert.equal(none.related_records.state, "empty");
});

test("Arlington stores the record navigation with the header snapshot, from the related rows it keeps", async () => {
  const transport = {
    async readPermit() {
      return {
        header: { statusRaw: "Issued", expirationRaw: "12/10/2025", permitNumber: "LDAP23-00156-RA1" },
        info: [{ label: "Work Location", value: "4834 LANGSTON BLVD, ARLINGTON, VA 22207" }],
        workflow: { recognized: true, expanded: true, stages: [{ name: "Plan Review", complete: true, children: [] }] },
        related: { read: true, rows: [{ permitNumber: "LDAP23-00156-RA1", recordType: "LDA - Revision to Approved" }], confirmedEmpty: false },
        inspections: { read: true, rows: [], expected: null },
        reviews: { present: false, rows: [] },
        files: { read: true, complete: true, folders: [{ key: "eplan", name: "ePlan Review", parent: null, filesCount: 0 }], documents: [] },
        portal: { attachments: { opened: true, count: 0, confirmedEmpty: true }, payments: { offered: true }, planReview: { state: "unused", documents: 0 } },
      };
    },
  };
  const adapter = createArlingtonAdapter({ transport });
  const { sections } = await adapter.fetchPermit({ portal_record_id: "25REC-00000-00QZ7|Building", permit_number: "LDAP23-00156-RA1" });
  const nav = sections.status.raw.navigation;
  assert.equal(nav.version, 1);
  assert.equal(nav.sections.plan_review.state, "unavailable");
  assert.equal(nav.sections.related_records.state, "not_captured", "the record's own row is not a related record");
  assert.equal(nav.sections.attachments.state, "empty");
  assert.deepEqual(Object.keys(sections)[0], "status");
  const { batch } = buildBatch({ adapterKey: "arlington-accela", portalRecordId: "25REC-00000-00QZ7|Building", sections });
  const snap = batch.snapshots.find((s) => s.section === "status");
  assert.equal(snap.payload.navigation.sections.plan_review.state, "unavailable");
  assert.equal(snap.payload.header.statusRaw, "Issued");

  const legacy = createArlingtonAdapter({ transport: { async readPermit() { const part = await transport.readPermit(); delete part.portal; return part; } } });
  const old = await legacy.fetchPermit({ portal_record_id: "25REC-00000-00QZ7|Building" });
  assert.deepEqual(Object.keys(old.sections.status.raw), ["header"]);
  const failed = createArlingtonAdapter({ transport: { async readPermit() { const part = await transport.readPermit(); part.header = {}; return part; } } });
  assert.equal((await failed.fetchPermit({ portal_record_id: "25REC-00000-00QZ7|Building" })).sections.status.status, "failed");
});

/** The batch the worker hands to afterPermit: this sync's own file list. */
function listingBatch(ids, status = "ok") {
  return { sections: { files: { status, tables: { permit_documents: ids.map((key) => ({ key, hash: "h", fields: {} })) } } } };
}

test("file capture downloads one permitted document at a time and skips rows without a download", async () => {
  const order = [];
  let active = 0;
  const transport = {
    async focusRecord() {},
    async downloadDocument(doc) {
      active += 1;
      assert.equal(active, 1);
      order.push(doc.portal_file_id);
      active -= 1;
      if (doc.portal_file_id.endsWith("bad")) throw Object.assign(new Error("eplan_body_not_pdf"), { code: "portal_changed" });
      return { buf: PDF, contentType: "application/pdf", endpoint: "eplan_document_stream" };
    },
  };
  const recorded = [];
  const repo = {
    async documents() {
      return [
        { id: "d1", portal_file_id: "eplan:2831043", file_name: "letter.pdf", download_permitted: true, download_status: "not_requested", size_bytes: null },
        { id: "d2", portal_file_id: "eplan-listed:report", file_name: "report.pdf", download_permitted: false, download_status: "not_permitted" },
        { id: "d3", portal_file_id: "eplan:bad", file_name: "bad.pdf", download_permitted: true, download_status: "not_requested", size_bytes: null },
      ];
    },
    async recordDocument(row) { recorded.push(row); return row.status === "stored" ? "stored" : row.status; },
  };
  const storage = { async put(path, body, contentType) { return { path, sha256: body.sha256, size: body.size, contentType }; } };
  const capture = createArlingtonFileCapture({ transport, repo, storage, env: { PERMIT_SYNC_DEEP_MAX_FILES: "10", PERMIT_SYNC_DEEP_MAX_BYTES: "50000000" } });
  const metrics = await capture({ result: { permit_id: "permit-1" }, batch: listingBatch(["eplan:2831043", "eplan-listed:report", "eplan:bad"]), job: { id: "job-1", options: {} }, record: {} });
  assert.deepEqual(order, ["eplan:2831043", "eplan:bad"]);
  assert.equal(metrics.files_downloaded, 1);
  assert.equal(metrics.files_failed, 1);
  assert.equal(recorded.some((r) => r.documentId === "d2"), false);
  assert.equal(recorded.find((r) => r.documentId === "d1").status, "stored");
});

test("Accela bodies keep real file types and reject an empty body, HTML, and a type mismatch", () => {
  assert.equal(classifyPortalBody({ header: PNG, size: PNG.length, contentType: "image/png" }).contentType, "image/png");
  assert.equal(classifyPortalBody({ header: ZIP, size: ZIP.length, contentType: "application/octet-stream" }).kind, "zip");
  assert.equal(classifyPortalBody({ header: PDF, size: PDF.length, contentType: "application/octet-stream" }).ok, true);
  assert.equal(classifyPortalBody({ header: PDF, size: PDF.length, contentType: "application/octet-stream" }).contentType, "application/pdf");
  assert.equal(classifyPortalBody({ header: Buffer.from("<html>attachment page</html>"), size: 27, contentType: "application/octet-stream" }).error, "html_instead_of_file");
  assert.equal(classifyPortalBody({ header: PDF, size: PDF.length, contentType: "application/pdf" }).ok, true);
  assert.equal(classifyPortalBody({ header: Buffer.alloc(0), size: 0, contentType: "application/pdf" }).error, "empty_body");
  assert.equal(classifyPortalBody({ header: Buffer.from("<!doctype html><html>Sign in</html>"), size: 32, contentType: "text/html" }).error, "html_instead_of_file");
  assert.equal(classifyPortalBody({ header: PDF, size: PDF.length, contentType: "text/html" }).kind, "pdf");
  assert.equal(classifyPortalBody({ header: PNG, size: PNG.length, contentType: "application/pdf" }).error, "content_type_mismatch");
  assert.equal(policy.downloadLimits({}).maxFiles, 10);
  assert.equal(policy.downloadLimits({}).maxBytes, 50 * 1024 * 1024);
});

test("An Accela CSV attachment is stored as text/csv; markup and unnamed text are still rejected", () => {
  const CSV = Buffer.from("ADDRESS,STREET,ZIP\r\n1234,N GLEBE RD,22201\r\n", "latin1");
  const name = "Other Supporting Document - CSV_EXPORTS\\New_Address_Summary_20220519_171652.csv (INAD22-00028)";
  const csv = classifyPortalBody({ header: CSV, size: CSV.length, contentType: "application/octet-stream", fileName: name });
  assert.deepEqual(csv, { ok: true, contentType: "text/csv", kind: "text" });
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "application/octet-stream", fileName: "New_Address_Summary.csv" }).contentType, "text/csv");
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "text/csv" }).contentType, "text/csv");
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "text/plain", fileName: "notes.txt" }).contentType, "text/plain");
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "text/csv", fileName: name }).ok, true);
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "application/octet-stream" }).error, "unrecognized_file");
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "text/plain" }).error, "html_instead_of_file");
  const page = Buffer.from("<!doctype html><html>attachment page</html>");
  assert.equal(classifyPortalBody({ header: page, size: page.length, contentType: "application/octet-stream", fileName: name }).error, "html_instead_of_file");
  assert.equal(classifyPortalBody({ header: CSV, size: CSV.length, contentType: "application/json", fileName: name }).error, "html_instead_of_file");
  const binary = Buffer.from([0x41, 0x42, 0x00, 0x01, 0x02, 0x43]);
  assert.equal(classifyPortalBody({ header: binary, size: binary.length, contentType: "application/octet-stream", fileName: name }).error, "unrecognized_file");
});

test("Arlington capture has no file or byte cap, resumes after a stop, and does not download a stored file again", async () => {
  const many = Array.from({ length: 11 }, (_, i) => ({
    id: `f${i}`,
    portal_file_id: `eplan:${2800000 + i}`,
    file_name: i === 1 ? "photo.png" : `sheet-${i}.pdf`,
    download_permitted: true,
    download_status: "not_requested",
    size_bytes: i === 0 ? 60 * 1024 * 1024 : 1024,
  }));
  const stored = new Set();
  const calls = [];
  let stop = true;
  const batch = listingBatch(many.map((d) => d.portal_file_id));
  const transport = {
    async focusRecord() {},
    async downloadDocument(doc) {
      calls.push(doc.portal_file_id);
      if (stop && calls.length > 1) throw new ShutdownError();
      if (String(doc.file_name).endsWith(".png")) return { buf: PNG, contentType: "image/png", endpoint: "accela_attachment" };
      return { buf: PDF, contentType: "application/pdf", endpoint: "eplan_document_stream" };
    },
  };
  const repo = {
    async documents() {
      return many.map((d) => (stored.has(d.id) ? { ...d, download_status: "stored", sha256: "a".repeat(64) } : { ...d }));
    },
    async recordDocument(row) {
      if (row.status === "stored") stored.add(row.documentId);
      return row.status === "stored" ? "stored" : row.status;
    },
  };
  const storage = { async put(path, body, contentType) { return { path, sha256: body.sha256, size: body.size, contentType }; } };
  const capture = createArlingtonFileCapture({
    transport, repo, storage,
    env: { PERMIT_SYNC_DEEP_MAX_FILES: "10", PERMIT_SYNC_DEEP_MAX_BYTES: String(50 * 1024 * 1024), PERMIT_SYNC_DEEP_MAX_FILE_BYTES: String(200 * 1024 * 1024) },
  });
  await assert.rejects(capture({ result: { permit_id: "p" }, batch, job: { id: "j", options: { max_files: 10, max_bytes: 50 * 1024 * 1024 } }, record: {} }), ShutdownError);
  assert.equal(stored.size, 1);
  assert.equal(calls.length, 2);

  stop = false;
  calls.length = 0;
  const resumed = await capture({ result: { permit_id: "p" }, batch, job: { id: "j", options: {} }, record: {}, heartbeat: async () => true });
  assert.equal(resumed.files_deferred, 0);
  assert.equal(resumed.files_downloaded, 10);
  assert.equal(calls.length, 10);
  assert.equal(stored.size, 11);
  const png = calls.find((id) => id.endsWith("1"));
  assert.equal(png, "eplan:2800001");

  calls.length = 0;
  const again = await capture({ result: { permit_id: "p" }, batch, job: { id: "j2", options: {} }, record: {} });
  assert.equal(again.files_downloaded, 0);
  assert.equal(again.files_deferred, 0);
  assert.deepEqual(calls, []);

  await assert.rejects(
    capture({ result: { permit_id: "p" }, batch, job: { id: "j3" }, record: {}, heartbeat: async () => false }),
    LeaseLostError,
  );
});

test("a login page during a download restores the session instead of storing the page", async () => {
  const transport = {
    async focusRecord() {},
    async downloadDocument() {
      return { buf: Buffer.from("<!doctype html><html>Sign in txtUserId</html>"), contentType: "text/html", endpoint: "accela_attachment" };
    },
  };
  const recorded = [];
  const repo = {
    async documents() {
      return [{ id: "d", portal_file_id: "accela:x", file_name: "a.pdf", download_permitted: true, download_status: "not_requested", size_bytes: 10 }];
    },
    async recordDocument(row) { recorded.push(row); return row.status; },
  };
  const capture = createArlingtonFileCapture({ transport, repo, storage: { async put() { throw new Error("html must not be stored"); } } });
  await assert.rejects(capture({ result: { permit_id: "p" }, batch: listingBatch(["accela:x"]), job: { id: "j" }, record: {} }), (err) => err && err.code === "session_ended");
  assert.equal(recorded.length, 0);
});

function captureHarness(rows, { downloadDocument } = {}) {
  const calls = [];
  const recorded = [];
  const transport = {
    async focusRecord() {},
    async downloadDocument(doc, opts) {
      calls.push(doc.portal_file_id);
      if (downloadDocument) return downloadDocument(doc, opts);
      return { buf: PDF, contentType: "application/pdf", endpoint: "eplan_document_stream" };
    },
  };
  const repo = {
    async documents() { return rows.map((r) => ({ ...r })); },
    async recordDocument(row) { recorded.push(row); return row.status === "stored" ? "stored" : row.status; },
  };
  const storage = { async put(p, body, contentType) { return { path: p, sha256: body.sha256, size: body.size, contentType }; } };
  const capture = createArlingtonFileCapture({ transport, repo, storage, env: {} });
  return { capture, calls, recorded };
}

const HISTORICAL = [
  { id: "h1", portal_file_id: "eplan:1366240", file_name: "CS1.0-COVER SHEET", download_permitted: true, download_status: "failed", capture_attempts: 2, capture_next_attempt_at: "2020-01-01T00:00:00Z" },
  { id: "h2", portal_file_id: "eplan:1256197", file_name: "CTBO-39084 ADA FORM", download_permitted: true, download_status: "not_requested" },
  { id: "h3", portal_file_id: "accela:ctl00$lnkFileName", file_name: "kept.pdf", download_permitted: true, download_status: "not_requested" },
];

test("files that the portal does not list in this sync are not downloaded and their rows are left alone", async () => {
  // Plan Review is not offered: the sync lists only the Accela attachment, so the stored ePlan references are history.
  const lists = [
    listingBatch(["accela:ctl00$lnkFileName"], "partial"),
    listingBatch([], "failed"),
    undefined,
  ];
  for (const batch of lists) {
    const { capture, calls, recorded } = captureHarness(HISTORICAL);
    const metrics = await capture({ result: { permit_id: "p" }, batch, job: { id: "j" }, record: {} });
    const onlyAccela = batch && batch.sections.files.status === "partial";
    assert.deepEqual(calls, onlyAccela ? ["accela:ctl00$lnkFileName"] : []);
    assert.equal(metrics.files_not_listed, onlyAccela ? 2 : 3);
    assert.equal(recorded.filter((r) => r.documentId === "h1" || r.documentId === "h2").length, 0, "no failed attempt, no stored write");
    assert.equal(metrics.files_failed, 0);
  }
});

test("an unavailable ePlan section records nothing against the file and skips that record's other ePlan files", async () => {
  const rows = [
    { id: "e1", portal_file_id: "eplan:2000001", file_name: "a.pdf", download_permitted: true, download_status: "not_requested" },
    { id: "e2", portal_file_id: "eplan:2000002", file_name: "b.pdf", download_permitted: true, download_status: "not_requested" },
    { id: "a1", portal_file_id: "accela:ctl00$lnkFileName", file_name: "c.pdf", download_permitted: true, download_status: "not_requested" },
  ];
  const { capture, calls, recorded } = captureHarness(rows, {
    downloadDocument: async (doc) => {
      if (doc.portal_file_id.startsWith("eplan:")) throw sectionUnavailableError("missing");
      return { buf: PDF, contentType: "application/pdf", endpoint: "accela_attachment" };
    },
  });
  const metrics = await capture({ result: { permit_id: "p" }, batch: listingBatch(rows.map((r) => r.portal_file_id)), job: { id: "j" }, record: {} });
  assert.deepEqual(calls, ["eplan:2000001", "accela:ctl00$lnkFileName"]);
  assert.equal(metrics.files_section_unavailable, 2);
  assert.equal(metrics.files_failed, 0);
  assert.deepEqual(recorded.map((r) => [r.documentId, r.status]), [["a1", "stored"]]);
  assert.equal(sectionUnavailableError("x").code, "section_unavailable");
  for (const state of ["missing", "unavailable", "unused", "no_approved_sets"]) assert.equal(SECTION_UNAVAILABLE_STATES.has(state), true);
  assert.equal(SECTION_UNAVAILABLE_STATES.has("gateway"), false, "a gateway timeout is transient, not an unavailable section");
});

test("a section that becomes available again is reconsidered without any manual action", async () => {
  const classified = {
    id: "h1", portal_file_id: "eplan:1366240", file_name: "CS1.0-COVER SHEET",
    download_permitted: false, download_status: "not_permitted", capture_attempts: 2,
    download_error: "portal_section_unavailable: not currently accessible through the portal",
  };
  // Section unavailable: not listed, not downloaded.
  let run = captureHarness([classified]);
  await run.capture({ result: { permit_id: "p" }, batch: listingBatch([], "partial"), job: { id: "j" }, record: {} });
  assert.deepEqual(run.calls, []);
  // Still classified even if a list were present: the portal flag is false, so no download is attempted.
  run = captureHarness([classified]);
  await run.capture({ result: { permit_id: "p" }, batch: listingBatch(["eplan:1366240"]), job: { id: "j" }, record: {} });
  assert.deepEqual(run.calls, []);
  // The portal lists the file again: the batch apply sets download_permitted true and moves not_permitted back to
  // not_requested (apply_permit_sync_batch), and the same capture now downloads it.
  run = captureHarness([{ ...classified, download_permitted: true, download_status: "not_requested" }]);
  const metrics = await run.capture({ result: { permit_id: "p" }, batch: listingBatch(["eplan:1366240"]), job: { id: "j" }, record: {} });
  assert.deepEqual(run.calls, ["eplan:1366240"]);
  assert.equal(metrics.files_downloaded, 1);
  assert.equal(run.recorded[0].status, "stored");
});

test("the three portal-inaccessible documents are classified so they are neither retried nor counted as failed", () => {
  const rows = [
    { portal_file_id: "eplan:2121479", file_name: "C-320 Hydrographs" },
    { portal_file_id: "eplan:1366240", file_name: "CS1.0-COVER SHEET" },
    { portal_file_id: "eplan:1256197", file_name: "CTBO-39084 ADA FORM" },
  ].map((r) => ({
    ...r, download_permitted: false, download_status: "not_permitted", capture_attempts: 3, removed_at: null,
    download_error: "portal_section_unavailable: not currently accessible through the portal",
  }));
  // Arlington downloads only rows the portal flags downloadable; a false flag is never attempted and never "failed".
  assert.equal(rows.every((r) => r.download_permitted !== true), true);
  assert.equal(policy.openItems({ documents: rows }).files_failed_open, 0);
  assert.equal(rows.some((r) => policy.documentState(r).startsWith("retry_")), false);
  // The listing flag decides the lifecycle again as soon as the portal lists the file.
  assert.equal(policy.documentState({ ...rows[0], download_permitted: true, download_status: "not_requested" }), "pending");
});

test("an ePlan download retries once only for a listed file, and an unavailable section is not a failure", () => {
  const transport = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.match(transport, /attempt === 1 && opened && SECTION_UNAVAILABLE_STATES\.has\(opened\.state\)\) throw sectionUnavailableError/);
  assert.equal(transport.includes('new PortalChangedError("ePlan frame is not open")'), true);
  const capture = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/capture.js"), "utf8");
  assert.match(capture, /listed\.has\(String\(doc\.portal_file_id\)\)/);
});

test("related records keep the permit, type and date and do not treat the header as a record", () => {
  const rows = parse.parseRelatedRecords(`
    <table>
      <tr><td>Record Number</td><td>Record Type</td><td>Date</td><td>View</td></tr>
      <tr><td><a href="CapDetail.aspx?Module=Zoning&amp;capID1=26REC&amp;capID2=00000&amp;capID3=00DW4">COFO26-00417</a></td><td>Certificate of Occupancy</td><td>06/17/2026</td><td>View</td></tr>
      <tr><td>FIRE26-00394</td><td>Fire</td><td>07/23/2026</td><td>View</td></tr>
    </table>`);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].permitNumber, "COFO26-00417");
  assert.equal(rows[0].recordType, "Certificate of Occupancy");
  assert.equal(rows[0].dateRaw, "06/17/2026");
  assert.equal(rows[0].module, "Zoning");
  assert.equal(rows[1].recordType, "Fire");
  const dump = parse.parseRelatedRecords(`
    <table>
      <tr><td>Record Number</td><td>Record Type</td></tr>
      <tr><td>COFO26-00417</td><td>Certificate of Occupancy</td></tr>
      <tr><td>CEPL21-00073 ProjecInformatio Is the work in a residential building that is 3 stories CNT_1 qty_dflu ${"x".repeat(200)} Project ID B2201003 Accela CAP ID 22CAP-00000-00001 Review Type 116 Plan Review Project Name Kitchen remodel Address 4427 31ST ST S CPHD Case # 21-100</td></tr>
    </table>`);
  assert.deepEqual(dump.map((row) => row.permitNumber), ["COFO26-00417"]);
  const recovered = parse.projectInfoFromRelatedDump(`<table><tr><td>CEPL21-00073 ProjecInformatio Is the work in a residential building CNT_1 qty_dflu Project ID B2201003 Accela CAP ID 22CAP-00000-00001 Review Type 116 Plan Review Project Name Kitchen remodel Address 4427 31ST ST S CPHD Case # 21-100</td></tr></table>`);
  assert.equal(recovered.find((field) => field.label === "Project ID").value, "B2201003");
  assert.equal(recovered.find((field) => field.label === "Plan Review Project Name").value, "Kitchen remodel");
  assert.equal(parse.relatedRecordsConfirmedEmpty("<div>Related Records</div><div>No records found.</div>"), true);
  assert.equal(parse.relatedRecordsConfirmedEmpty(`<td>${"ProjecInformatio ".repeat(40)}</td>`), false);
  const inspections = parse.parseInspections(`
    <div>Completed (2) Approved - 1; Rejected - 1
      Approved C. Framing (34252958) Result on 09/18/2026 at 12:52 PM
      Rejected C. Ceiling Close-in (34264588) Result on 09/30/2026 at 09:37 AM
      You have not added any inspections.
    </div>`);
  assert.equal(inspections.length, 2);
  assert.equal(inspections[0].status, "Approved");
  assert.equal(inspections[0].name, "C. Framing");
  assert.equal(inspections[0].dateRaw, "09/18/2026");
  assert.equal(parse.inspectionExpected(`<div>Completed (8)</div>`), 8);
  const abbreviated = parse.parseInspections(`
    <div>Completed (2) NOTE - 1; REJ - 1
      You have not added any inspections.
      REJ C. Wall Close-in (32545038) Result by: STH on 06/08/2022 at 12:00 PM
      NOTE C. Wall Close-in (32545563) Result by: STH on 06/09/2022 at 12:00 PM
    </div>`);
  assert.equal(abbreviated.length, 2);
  assert.equal(abbreviated[0].status, "Rejected");
  assert.equal(abbreviated[0].name, "C. Wall Close-in");
  assert.equal(abbreviated[0].inspectionId, "32545038");
  assert.equal(abbreviated[0].dateRaw, "06/08/2022");
  assert.equal(abbreviated[1].status, "Note");
  assert.equal(abbreviated[1].inspectionId, "32545563");
  const history = parse.parseProcessingStatus(`
    Previously Active Collapse Application Submittal
    Due on 12/31/9999, assigned to OnBase Plan Review Marked as In Progress on 05/21/2024 by OnBase Plan Review
    Previously Active Collapse Completeness Check
    Due on 12/31/9999, assigned to Pierre Johnson Marked as Accepted Fees Due on 06/05/2024 by OnBase Plan Review
    Complete Collapse Inspection
    Due on 03/20/2025, assigned to Pierre Johnson Marked as Plan Set Ready on 03/20/2025 by OnBase Plan Review
    Due on 12/31/9999, assigned to Pierre Johnson Marked as Finaled on 05/15/2026 by Jon McDonald`);
  assert.equal(history.stages[0].previouslyActive, true);
  assert.equal(history.stages[2].complete, true);
  const tasks = norm.taskItems(history.stages);
  assert.equal(tasks.length, 4);
  assert.equal(tasks[0].fields.due_at, null);
  assert.equal(tasks[0].fields.group_name, "OnBase Plan Review");
  assert.equal(tasks[0].fields.status, "In Progress");
  assert.equal(tasks[1].fields.group_name, null);
  assert.equal(tasks[1].fields.status, "Accepted Fees Due");
  assert.equal(tasks[3].fields.status, "Finaled");
  assert.equal(norm.workflowItems(history.stages)[2].fields.state, "Complete");
});

test("inspections, related records and project information stay out of the official status", async () => {
  const adapter = createArlingtonAdapter({
    transport: {
      async readPermit() {
        return {
          header: { statusRaw: "Finaled", expirationRaw: "05/03/2027", reviewType: "116" },
          module: "Building",
          info: [{ label: "Address", value: "4300 WILSON BLVD" }],
          related: {
            read: true,
            rows: [
              { permitNumber: "CTBO26-01812", module: "Building", cap1: "26REC", cap2: "00000", cap3: "009BF", statusRaw: "Finaled" },
              { permitNumber: "COFO26-00417", module: "Zoning", cap1: "26REC", cap2: "00000", cap3: "00DW4", statusRaw: "Finaled" },
            ],
          },
          projectInfo: { read: true, fields: [{ label: "Project Status", value: "Permit Issued" }, { label: "Review Type", value: "116" }] },
          inspections: { read: true, rows: [{ name: "Final Building", status: "Finaled", dateRaw: "11/16/2026" }] },
          workflow: { recognized: true, expanded: true, stages: [{ name: "Final Review", previouslyActive: true, children: [{ status: "Approved", statusDateRaw: "07/24/2026", dueRaw: "12/31/9999", assignee: "OnBase Plan Review", index: 0 }] }] },
          reviews: { present: true, complete: true, rows: [{ id: "CB-10", status: "VOID Open", body: "void", cycle: 1 }] },
          files: { read: true, complete: true, documents: [], folders: [], expectedDocuments: 0 },
        };
      },
    },
  });
  const { sections } = await adapter.fetchPermit({ portal_record_id: "26REC-00000-009BF|Building" });
  assert.equal(sections.status.fields.status, "finaled");
  assert.equal(sections.status.fields.status_raw, "Finaled");
  const related = sections.info.raw.groups.find((g) => g.title === "Related Records");
  assert.deepEqual(related.rows.map((r) => r.permitNumber), ["COFO26-00417"]);
  assert.equal(sections.info.raw.groups.find((g) => g.title === "Project Information").fields[0].label, "ePlan Project Status");
  assert.equal(sections.tasks.tables.permit_tasks.some((t) => t.fields.workflow_portal_id === "Inspections"), true);
  assert.equal(sections.tasks.tables.permit_tasks[0].fields.due_at, null);
  assert.equal(sections.workflows.tables.permit_workflows[0].fields.state, "Previously active");
  assert.equal(sections.files.status, "ok");
});

test("a project-info form is stored as project information and is not a related record", async () => {
  const adapter = createArlingtonAdapter({
    transport: {
      async readPermit() {
        return {
          header: { statusRaw: "Expired", expirationRaw: "05/02/2024" },
          module: "Building",
          info: [{ label: "Work Location", value: "4427 31ST ST S" }],
          related: {
            read: true,
            confirmedEmpty: false,
            rows: [
              { permitNumber: "COFO26-00417", recordType: "Certificate of Occupancy", module: "Zoning", cap1: "26REC", cap2: "00000", cap3: "00DW4" },
              { permitNumber: "CEPL21-00073", recordType: `ProjecInformatio Is the work in a residential building CNT_1 qty_dflu ${"x".repeat(180)} Project ID B2201003 Accela CAP ID 22CAP-00000-00001 Review Type 116 Plan Review Project Name Kitchen remodel Address 4427 31ST ST S CPHD Case # 21-100` },
            ],
          },
          projectInfo: { read: false, fields: [], error: "project information was not opened" },
          workflow: { recognized: true, expanded: true, stages: [{ name: "Inspection", children: [] }] },
          files: { read: true, complete: false, documents: [], folders: [], error: "attachment list was not ready" },
        };
      },
    },
  });
  const { sections } = await adapter.fetchPermit({ portal_record_id: "22BG2-00000-01J2C|Building", permit_number: "B2201008" });
  const related = sections.info.raw.groups.find((g) => g.title === "Related Records");
  const project = sections.info.raw.groups.find((g) => g.title === "Project Information");
  assert.deepEqual(related.rows.map((row) => row.permitNumber), ["COFO26-00417"]);
  assert.equal(related.confirmedEmpty, false);
  assert.equal(project.fields.find((field) => field.label === "Plan Review Project Name").value, "Kitchen remodel");
  assert.equal(sections.info.status, "ok");
  assert.equal(sections.files.status, "partial");
});

test("a daily Arlington source is enqueued by the shared scheduler and does not enable DC", async () => {
  const { createDeepDb } = require("./helpers/permit-sync-deep");
  const h = await createDeepDb();
  const adminId = "70000000-0000-4000-8000-000000000001";
  const ownerId = "70000000-0000-4000-8000-000000000002";
  const dcId = "70000000-0000-4000-8000-0000000000d1";
  const arlingtonId = "70000000-0000-4000-8000-0000000000a1";
  const envelope = '{"pc_v":"1","iv":"aXY=","at":"YXQ=","ct":"Y3Q="}';
  await h.db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4)`, [adminId, "a@test.invalid", ownerId, "o@test.invalid"]);
  await h.db.query(`INSERT INTO public.profiles (user_id) VALUES ($1), ($2) ON CONFLICT (user_id) DO NOTHING`, [adminId, ownerId]);
  await h.db.query(`INSERT INTO public.user_roles (user_id, role) VALUES ($1, 'admin')`, [adminId]);
  await h.db.query(
    `INSERT INTO public.portal_credentials (id, user_id, jurisdiction, portal_username, portal_password, permit_number)
     VALUES ($1, $3, 'Washington DC - ProjectDox', 'dc-acct@example.test', $4, 'B1'),
            ($2, $3, 'Arlington County - Accela', 'arl-acct@example.test', $4, 'CTBO26-01812')`,
    [dcId, arlingtonId, ownerId, envelope],
  );
  const admin = (sql, params = []) => h.db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [adminId]);
    await tx.exec(`SET LOCAL ROLE authenticated`);
    return (await tx.query(sql, params)).rows;
  });
  await admin(`SELECT admin_set_permit_sync_source($1, 'dc-projectdox', false, '{}'::jsonb)`, [dcId]);
  await admin(`SELECT admin_set_permit_sync_source($1, 'arlington-accela', false, '{}'::jsonb)`, [arlingtonId]);
  const schedule = { frequency: "daily", time: "06:00", timezone: "America/New_York" };
  const saved = (await admin(
    `SELECT public.admin_set_permit_sync_schedule(p_credential_id => $1, p_enabled => $2, p_schedule => $3::jsonb, p_deep_defaults => $4::jsonb, p_max_attempts => $5) AS r`,
    [arlingtonId, true, JSON.stringify(schedule), null, null],
  ))[0].r;
  assert.equal(saved.automation_enabled, true);
  assert.equal(saved.status, "active");
  await h.db.query(`UPDATE permit_sync_sources SET schedule_enabled_at = now() - interval '1 day', last_scheduled_at = NULL WHERE credential_id = $1`, [arlingtonId]);
  assert.equal(await h.svc(`SELECT enqueue_permit_sync_runs()`), 1);
  assert.equal(await h.svc(`SELECT enqueue_permit_sync_runs()`), 0);
  const jobs = (await h.db.query(`SELECT adapter_key, trigger, worker_mode, status FROM permit_sync_jobs`)).rows;
  assert.deepEqual(jobs.map((j) => j.adapter_key), ["arlington-accela"]);
  assert.equal(jobs[0].trigger, "scheduled");
  assert.equal(jobs[0].worker_mode, "deep");
  const dc = (await h.db.query(`SELECT automation_enabled FROM permit_sync_sources WHERE credential_id = $1`, [dcId])).rows[0];
  assert.equal(dc.automation_enabled, false);
});

test("Arlington uses its own lock and does not change the DC download block or numeric scope", async () => {
  assert.equal(lock.portalForUrl("https://aca-prod.accela.com/ARLINGTONCO/Dashboard.aspx"), "arlington");
  assert.equal(lock.portalForUrl("https://aca-prod.accela.com/OTHER/Dashboard.aspx"), null);
  assert.equal(lock.portalForUrl("https://prd-ermsaccela-az.arlingtonva.us/PlanReviewIntegrated/Plan"), "arlington");
  assert.equal(lock.isDcPortalUrl("https://aca-prod.accela.com/ARLINGTONCO"), false);
  assert.equal(lock.portalForUrl("https://washington-dc-us.avolvecloud.com"), "dc");
  assert.deepEqual(downloadDecision({ adapterKey: "dc-projectdox", env: { PERMIT_SYNC_DOWNLOADS_ENABLED: "true" }, settings: { download_permitted: true }, accountDownload: true }), { download: false, reason: "dc_account_download_disabled" });

  const full = { PERMIT_SYNC_WORKER_ENABLED: "true", PERMIT_SYNC_LIVE_PORTAL_APPROVED: "A-3", SUPABASE_URL: "u", SUPABASE_SERVICE_ROLE_KEY: "k", PORTAL_CREDENTIALS_ENCRYPTION_KEY: "x", PERMIT_SYNC_MODE: "deep" };
  assert.equal(worker.startupCheck({ ...full, PERMIT_SYNC_ONLY_PORTAL_RECORD_IDS: "B2407514" }).ok, false);
  assert.equal(worker.startupCheck({ ...full, PERMIT_SYNC_ONLY_PORTAL_RECORD_IDS: "11105,arlington-accela:26REC-00000-009BF|Building" }).ok, true);
  assert.deepEqual(worker.scopeForAdapter(["11105", "arlington-accela:26REC-00000-009BF|Building"], "dc-projectdox"), ["11105"]);
  assert.deepEqual(worker.scopeForAdapter(["11105", "arlington-accela:26REC-00000-009BF|Building"], "arlington-accela"), ["26REC-00000-009BF|Building"]);

  process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY = process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");
  const enc = require("../app/services/portal-credentials/portal-credentials-crypto").encryptPortalPassword("secret");
  const locks = [];
  const open = worker.buildOpenAdapter({
    supabase: {
      from(table) {
        const chain = {
          select() { return chain; }, eq() { return chain; },
          async single() {
            if (table === "portal_credentials") return { data: { portal_username: "acct", portal_password: enc, login_url: "https://evil.example/login" }, error: null };
            return { data: { settings: {} }, error: null };
          },
        };
        return chain;
      },
    },
    env: { PERMIT_SYNC_MODE: "json" },
    launchContext: async () => { throw new Error("browser should be created by the transport"); },
    createTransport: async () => { throw new Error("DC transport must not open an Arlington job"); },
    createArlingtonTransport: async (opts) => {
      assert.equal(opts.loginUrl, null);
      return { close: async () => {}, listRecords: async () => ({ rows: [], total: 0, pageSize: 10 }), readPermit: async () => ({}) };
    },
    lock: async (a) => { locks.push(a.portal); },
  });
  const session = await open({ adapter_key: "arlington-accela", credential_id: "c1" });
  assert.equal(session.adapter.key, "arlington-accela");
  assert.deepEqual(locks, ["arlington"]);
  assert.equal(typeof session.afterPermit, "function");
  await session.close();
});

test("saved Arlington discovery is reused without opening My Records", async () => {
  let calls = 0;
  const adapter = createArlingtonAdapter({
    transport: { async listRecords() { calls += 1; return { rows: [], total: 0, pageSize: 10 }; } },
    catalog: {
      discovery_complete: true,
      expected_total: 77,
      discovered: [{ portal_record_id: "26REC-00000-009BF|Building", fields: { permit_number: "CTBO26-01812" } }],
    },
  });
  const found = await adapter.discover();
  assert.equal(calls, 0);
  assert.equal(found.reused, true);
  assert.equal(found.complete, true);
  assert.equal(found.records.length, 1);
  assert.equal(found.records[0].portal_record_id, "26REC-00000-009BF|Building");
});

test("an incomplete discovery checkpoint still has to list the portal", async () => {
  let calls = 0;
  const adapter = createArlingtonAdapter({
    transport: {
      async listRecords() {
        calls += 1;
        return null;
      },
    },
    catalog: { discovery_complete: false, discovered: [{ portal_record_id: "26REC-00000-009BF|Building", fields: {} }] },
  });
  await assert.rejects(adapter.discover(), (err) => err && err.code === "portal_changed");
  assert.equal(calls, 2, "each section is tried once; nothing was listed, so nothing is invented");
});

test("Arlington pace matches the shared throttle gap and backs off without sending the next request", async () => {
  const { createAdaptivePace, limitFromStatus, challengeText } = require("../permit-sync/adapters/arlington-accela/pace");
  const { recordsNavigation, resumePlan, cooldownRemaining } = require("../permit-sync/adapters/arlington-accela/resume");
  let clock = 0;
  const slept = [];
  const pace = createAdaptivePace({
    minIntervalMs: 1500,
    maxIntervalMs: 8000,
    slowMs: 12000,
    now: () => clock,
    sleep: async (ms) => { slept.push(ms); clock += ms; },
  });
  await pace.wait();
  assert.deepEqual(slept, []);
  clock += 10000;
  pace.note(10000);
  await pace.wait();
  assert.deepEqual(slept, []);
  pace.note(13000);
  assert.equal(pace.interval(), 3000);
  clock += 1000;
  await pace.wait();
  assert.deepEqual(slept, [2000]);
  const limited = limitFromStatus({
    status: 429,
    resourceType: "document",
    retryAfter: "30",
    url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/CapDetail.aspx",
  });
  assert.equal(limited.code, "rate_limited");
  assert.equal(limited.retryAfterSeconds, 30);
  assert.equal(limitFromStatus({ status: 429, resourceType: "document", url: "https://performance.radar.cloudflare.com/beacon" }), null);
  assert.equal(limitFromStatus({ status: 200, resourceType: "document", url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/CapDetail.aspx" }), null);
  assert.equal(challengeText("Just a moment..."), true);
  pace.hold(limited);
  await assert.rejects(pace.wait(), (err) => err === limited);
  assert.equal(recordsNavigation({ url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/MyRecordsCap.aspx", moduleOpen: true }), "ready");
  assert.equal(recordsNavigation({ url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/MyRecordsCap.aspx", moduleOpen: false }), "expand");
  assert.equal(recordsNavigation({ url: "https://aca-prod.accela.com/ARLINGTONCO/Cap/CapDetail.aspx", moduleOpen: false }), "reload");
  const prior = {
    discovery_complete: true,
    expected_total: 77,
    discovered: [
      { portal_record_id: "26REC-00000-009BF|Building", fields: { permit_number: "CTBO26-01812" } },
      { portal_record_id: "26REC-00000-00001|Zoning", fields: { permit_number: "Z1" } },
    ],
    done: ["26REC-00000-009BF|Building", "26REC-00000-00001|Zoning"],
    portal_cooldown_until: new Date(clock + 5000).toISOString(),
  };
  const again = resumePlan(prior, { keepDone: true, redo: ["26REC-00000-009BF|Building"] });
  assert.equal(again.discovery_complete, true);
  assert.deepEqual(again.done, ["26REC-00000-00001|Zoning"]);
  assert.equal(again.discovered.length, 2);
  assert.equal(resumePlan({ discovery_complete: false, discovered: prior.discovered }), null);
  assert.equal(cooldownRemaining(prior, Date.parse(prior.portal_cooldown_until) - 1000), 1000);
  assert.equal(cooldownRemaining(prior, Date.parse(prior.portal_cooldown_until) + 1), 0);
});

test("Arlington cooldown refuses a browser and a saved catalog skips a new listing", async () => {
  process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY = process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");
  const enc = require("../app/services/portal-credentials/portal-credentials-crypto").encryptPortalPassword("secret");
  const saved = {
    discovery_complete: true,
    expected_total: 77,
    discovered: [{ portal_record_id: "26REC-00000-009BF|Building", fields: { permit_number: "CTBO26-01812" } }],
    portal_cooldown_until: new Date(Date.now() + 600000).toISOString(),
  };
  function supabaseFor(tableCheckpoint) {
    return {
      from(table) {
        const chain = {
          select() { return chain; },
          eq() { return chain; },
          order() { return chain; },
          limit() { return chain; },
          then(resolve) {
            resolve({ data: table === "permit_sync_jobs" ? [{ checkpoint: tableCheckpoint }] : [], error: null });
          },
          async single() {
            if (table === "portal_credentials") return { data: { portal_username: "acct", portal_password: enc, login_url: "https://aca-prod.accela.com/ARLINGTONCO/Login.aspx" }, error: null };
            return { data: { settings: {} }, error: null };
          },
        };
        return chain;
      },
    };
  }
  const blocked = worker.buildOpenAdapter({
    supabase: supabaseFor(saved),
    env: { PERMIT_SYNC_MODE: "deep" },
    launchContext: async () => { throw new Error("browser opened during cooldown"); },
    createArlingtonTransport: async () => { throw new Error("transport opened during cooldown"); },
    lock: async () => {},
  });
  await assert.rejects(blocked({ adapter_key: "arlington-accela", credential_id: "c1", checkpoint: {} }), (err) => err && err.code === "rate_limited");

  let listed = 0;
  const open = worker.buildOpenAdapter({
    supabase: supabaseFor({ ...saved, portal_cooldown_until: new Date(Date.now() - 1000).toISOString() }),
    env: { PERMIT_SYNC_MODE: "deep" },
    launchContext: async () => { throw new Error("browser should be created by the transport"); },
    createArlingtonTransport: async () => ({
      close: async () => {},
      async listRecords() { listed += 1; return { rows: [], total: 0, pageSize: 10 }; },
      async readPermit() { return {}; },
    }),
    lock: async () => {},
  });
  const session = await open({ adapter_key: "arlington-accela", credential_id: "c1", checkpoint: {} });
  const found = await session.adapter.discover();
  assert.equal(listed, 0);
  assert.equal(found.reused, true);
  assert.equal(found.records[0].portal_record_id, "26REC-00000-009BF|Building");
  await session.close();
});

test("progress accepts an Arlington record id and still rejects a bare pipe", () => {
  const sql = fs.readFileSync(path.join(__dirname, "../../supabase/migrations/20261203091000_permit_sync_progress_arlington_record_id.sql"), "utf8");
  const pattern = sql.match(/v_id !~ '([^']+)'/);
  assert.ok(pattern, "progress id check is present");
  const id = new RegExp(pattern[1]);
  assert.equal(id.test("11854"), true);
  assert.equal(id.test("26REC-00000-009BF|Building"), true);
  assert.equal(id.test("24REC-00000-00BRJ|Zoning"), true);
  assert.equal(id.test("26REC-00000-009BF|"), false);
  assert.equal(id.test("|Building"), false);
  assert.equal(id.test("26REC-00000-009BF|Building|extra"), false);
  assert.doesNotMatch(sql, /_permit_sync_validate_options/);
});

test("Arlington job scope strips the adapter prefix and still matches the stored record id", () => {
  const job = { adapter_key: "arlington-accela", options: { only_portal_record_ids: ["arlington-accela:22BG2-00000-01J2C|Building"] } };
  assert.deepEqual(jobScope(job), ["22BG2-00000-01J2C|Building"]);
  assert.deepEqual(jobScope(job, ["22BG2-00000-01J2C|Building"]), ["22BG2-00000-01J2C|Building"]);
  const dc = { adapter_key: "dc-projectdox", options: { only_portal_record_ids: ["11105"] } };
  assert.deepEqual(jobScope(dc), ["11105"]);
});

test("a partial refresh keeps a complete section and an Accela-only file list keeps stored ePlan files", async () => {
  const { createDeepDb } = require("./helpers/permit-sync-deep");
  const h = await createDeepDb();
  const doc = (key, name) => keyedItem(key, { file_name: name, download_permitted: true, folder_name: "Attachments" });
  const stage = (name) => keyedItem(name, { name, subtype: "Processing Status", state: "Listed" });
  const batch = (status, docs, stages) => buildBatch({
    adapterKey: "arlington-accela",
    portalRecordId: "22BG2-00000-01J2C|Building",
    sections: {
      files: {
        status,
        sourceKind: "html",
        tables: { permit_documents: docs },
        error: status === "ok" ? undefined : "attachment list was not ready",
      },
      workflows: {
        status,
        sourceKind: "html",
        tables: { permit_workflows: stages },
        error: status === "ok" ? undefined : "workflow stages were not fully expanded",
      },
    },
  }).batch;
  const first = await h.rpc("apply_permit_sync_batch", batch("ok", [
    doc("eplan:100", "plan.pdf"),
    doc("accela:keep", "permit.pdf"),
    doc("accela:drop", "old.pdf"),
  ], [stage("Issuance"), stage("Inspection")]));
  const permitId = first.permit_id;
  const eplanId = (await h.db.query(`SELECT id FROM permit_documents WHERE permit_id = $1 AND portal_file_id = 'eplan:100'`, [permitId])).rows[0].id;
  const sha = "ab".repeat(32);
  const recorded = await h.svc(`SELECT public.record_permit_document_capture_v2($1, $2::jsonb)`, [eplanId, JSON.stringify({
    status: "stored", access_path: "download", storage_path: `${permitId}/files/eplan_100.pdf`, sha256: sha,
    size_bytes: 1200, content_type: "application/pdf", source_endpoint: "accela_attachment",
  })]);
  assert.equal(recorded, "stored");

  await h.rpc("apply_permit_sync_batch", batch("partial", [doc("accela:keep", "permit.pdf")], [stage("Issuance")]));
  const section = (await h.db.query(`SELECT section, status, item_count FROM permit_section_state WHERE permit_id = $1 AND section IN ('files', 'workflows') ORDER BY section`, [permitId])).rows;
  assert.deepEqual(section, [
    { section: "files", status: "ok", item_count: 3 },
    { section: "workflows", status: "ok", item_count: 2 },
  ]);
  const still = async (key) => (await h.db.query(
    `SELECT download_status, storage_path IS NOT NULL AS has_path, removed_at IS NULL AS active FROM permit_documents WHERE permit_id = $1 AND portal_file_id = $2`,
    [permitId, key],
  )).rows[0];
  assert.deepEqual(await still("eplan:100"), { download_status: "stored", has_path: true, active: true });
  assert.equal((await still("accela:drop")).active, true);

  await h.rpc("apply_permit_sync_batch", batch("ok", [doc("accela:keep", "permit.pdf")], [stage("Issuance"), stage("Inspection")]));
  assert.deepEqual(await still("eplan:100"), { download_status: "stored", has_path: true, active: true });
  assert.equal((await still("accela:drop")).active, false, "a complete list still removes an Accela file that is gone");
  assert.equal((await still("accela:keep")).active, true);

  await h.rpc("apply_permit_sync_batch", batch("failed", [], []));
  const afterFailed = (await h.db.query(`SELECT status FROM permit_section_state WHERE permit_id = $1 AND section = 'workflows'`, [permitId])).rows[0];
  assert.equal(afterFailed.status, "ok");
  assert.deepEqual(await still("eplan:100"), { download_status: "stored", has_path: true, active: true });

  const infoBatch = (status, payload) => buildBatch({
    adapterKey: "arlington-accela",
    portalRecordId: "22BG2-00000-01J2C|Building",
    sections: {
      info: { status, sourceKind: "html", fields: { address: "4427 31ST ST S" }, raw: payload },
    },
  }).batch;
  await h.rpc("apply_permit_sync_batch", infoBatch("ok", {
    groups: [{ title: "Related Records", rows: [{ permitNumber: "COFO26-00417", recordType: "Certificate of Occupancy" }] }],
  }));
  await h.rpc("apply_permit_sync_batch", infoBatch("partial", {
    groups: [{ title: "Related Records", rows: [], confirmedEmpty: false }],
  }));
  const snaps = (await h.db.query(
    `SELECT payload FROM permit_snapshots WHERE permit_id = $1 AND section = 'info' ORDER BY captured_at DESC`,
    [permitId],
  )).rows;
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].payload.groups[0].rows[0].permitNumber, "COFO26-00417");
});

// ---------------------------------------------------------------------------------------------
// New-permit discovery: when a job lists My Records, when it reuses the saved inventory, and the
// guarantee that a temporary, short or partial listing never removes a stored permit.
// ---------------------------------------------------------------------------------------------

const SAVED_BUILDING = "26REC-00000-009BF|Building";
const SAVED_ZONING = "26REC-00000-00DW4|Zoning";

function capRow(module, cap3, number) {
  return { permitNumber: number, module, cap1: "26REC", cap2: "00000", cap3, statusRaw: "Finaled", draft: false };
}

/** A listing transport. `sections` = { Building: rows[], Zoning: rows[] }; `fail` = (module, page) => Error|null. */
function listingTransport(sections, { fail = () => null, pageSize = 10 } = {}) {
  const calls = [];
  return {
    calls,
    async listRecords(module, page) {
      calls.push(`${module}:${page}`);
      const err = fail(module, page);
      if (err) throw err;
      const all = sections[module] || [];
      return { rows: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, pageSize };
    },
    async readPermit() { return {}; },
    async close() {},
  };
}

const savedCheckpoint = (ids = [SAVED_BUILDING, SAVED_ZONING]) => ({
  discovery_complete: true,
  expected_total: ids.length,
  discovered: ids.map((id) => ({ portal_record_id: id, fields: { permit_number: id.split("|")[0] } })),
});

test("discoveryPlan: scheduled and Refresh all list first; targeted retries and resumed jobs reuse the inventory", () => {
  const { discoveryPlan } = require("../permit-sync/adapters/arlington-accela/resume");
  const seeded = savedCheckpoint().discovered;
  assert.deepEqual(discoveryPlan({ trigger: "scheduled", checkpoint: {}, options: {} }), { discover: true, reason: "scheduled" });
  assert.deepEqual(discoveryPlan({ trigger: "manual", checkpoint: {}, options: {} }), { discover: true, reason: "refresh_all" });
  assert.deepEqual(discoveryPlan({ trigger: "manual", checkpoint: {} }), { discover: true, reason: "refresh_all" });
  assert.deepEqual(discoveryPlan({ trigger: "manual", checkpoint: {}, options: { only_portal_record_ids: [] } }), { discover: true, reason: "refresh_all" });
  assert.equal(discoveryPlan({ trigger: "manual", checkpoint: {}, options: { only_portal_record_ids: [SAVED_BUILDING] } }).discover, false);
  assert.equal(discoveryPlan({ trigger: "manual", checkpoint: {}, options: { only_portal_record_ids: [SAVED_BUILDING] } }).reason, "targeted_refresh");
  // A checkpoint that carries an inventory (retry script with keepDone/redo, or an interrupted job) is never re-listed.
  for (const trigger of ["scheduled", "manual", undefined]) {
    assert.deepEqual(discoveryPlan({ trigger, checkpoint: { discovered: seeded, done: [] }, options: {} }), { discover: false, reason: "checkpoint_inventory" });
  }
  assert.equal(discoveryPlan({ trigger: "manual", checkpoint: { discovered: seeded }, options: {} }, { force: true }).discover, false);
  // Older jobs without a trigger keep the previous behavior; the env switch still forces a listing when there is no inventory.
  assert.equal(discoveryPlan({ checkpoint: {} }).discover, false);
  assert.equal(discoveryPlan({ checkpoint: {} }, { force: true }).reason, "forced");
  assert.equal(discoveryPlan(null).discover, false);
  const { resumePlan } = require("../permit-sync/adapters/arlington-accela/resume");
  const retry = resumePlan(savedCheckpoint(), { keepDone: true, redo: [SAVED_BUILDING] });
  assert.equal(discoveryPlan({ trigger: "manual", checkpoint: retry, options: {} }).discover, false, "a targeted retry seeded by resumePlan keeps its saved inventory");
});

test("openArlington lists for scheduled and Refresh all jobs and reuses the inventory for retries and resumed jobs", async () => {
  process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY = process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");
  const enc = require("../app/services/portal-credentials/portal-credentials-crypto").encryptPortalPassword("secret");
  const prior = savedCheckpoint();
  const supabase = {
    from(table) {
      const chain = {
        select() { return chain; }, eq() { return chain; }, is() { return chain; }, in() { return chain; },
        order() { return chain; }, limit() { return chain; }, range() { return chain; },
        then(resolve) {
          const data = table === "permit_sync_jobs" ? [{ checkpoint: prior }]
            : table === "permit_source_links" ? [{ permit_id: "p1" }, { permit_id: "p2" }]
              : table === "permits" ? [{ portal_record_id: SAVED_BUILDING }, { portal_record_id: SAVED_ZONING }] : [];
          resolve({ data, error: null });
        },
        async single() {
          if (table === "portal_credentials") return { data: { portal_username: "acct", portal_password: enc, login_url: "https://aca-prod.accela.com/ARLINGTONCO/Login.aspx" }, error: null };
          return { data: { settings: {} }, error: null };
        },
      };
      return chain;
    },
  };
  const sections = () => ({
    Building: [capRow("Building", "009BF", "CTBO26-01812"), capRow("Building", "0NEW1", "CTBO26-09999")],
    Zoning: [capRow("Zoning", "00DW4", "COFO26-00417")],
  });
  async function run(job, env = {}) {
    const transport = listingTransport(sections());
    const open = worker.buildOpenAdapter({
      supabase, env: { PERMIT_SYNC_MODE: "deep", ...env },
      launchContext: async () => { throw new Error("browser should be created by the transport"); },
      createArlingtonTransport: async () => transport,
      lock: async () => {},
    });
    const session = await open({ adapter_key: "arlington-accela", credential_id: "c1", checkpoint: {}, options: {}, ...job });
    const found = await session.adapter.discover();
    await session.close();
    return { found, listed: transport.calls.length };
  }

  for (const trigger of ["scheduled", "manual"]) {
    const { found, listed } = await run({ trigger });
    assert.ok(listed >= 2, `${trigger} lists Building and Zoning`);
    assert.equal(found.reused, undefined);
    assert.ok(found.records.some((r) => r.portal_record_id === "26REC-00000-0NEW1|Building"), `${trigger} finds the new permit`);
    assert.equal(found.complete, true, "every stored permit was listed again");
    assert.equal(found.records.length, 3);
  }

  const targeted = await run({ trigger: "manual", options: { only_portal_record_ids: [SAVED_BUILDING] } });
  assert.equal(targeted.listed, 0);
  assert.equal(targeted.found.reused, true);
  assert.equal(targeted.found.records.length, 2, "a targeted refresh keeps the saved inventory");

  const resumed = await run({ trigger: "scheduled", checkpoint: { discovered: prior.discovered, done: [SAVED_ZONING] } });
  assert.equal(resumed.listed, 0, "an interrupted job does not list again");
  const retryJob = await run({ trigger: "manual", checkpoint: require("../permit-sync/adapters/arlington-accela/resume").resumePlan(prior, { keepDone: true, redo: [SAVED_BUILDING] }) });
  assert.equal(retryJob.listed, 0);
  assert.equal(retryJob.found.reused, true);
  assert.equal((await run({ trigger: "manual", options: { only_portal_record_ids: [SAVED_BUILDING] } }, { PERMIT_SYNC_ARLINGTON_FORCE_DISCOVERY: "true" })).listed >= 2, true);
});

test("loadKnownPermitIds returns the live permits this credential holds and fails closed on a read error", async () => {
  const { loadKnownPermitIds } = require("../permit-sync/adapters/arlington-accela/resume");
  const filters = [];
  const client = (links, permits, error = null) => ({
    from(table) {
      const chain = {
        select() { return chain; },
        eq(col, v) { filters.push(`${table}.${col}=${v}`); return chain; },
        is(col, v) { filters.push(`${table}.${col} is ${v}`); return chain; },
        in() { return chain; }, range() { return chain; },
        then(resolve) { resolve({ data: table === "permit_source_links" ? links : permits, error }); },
      };
      return chain;
    },
  });
  const ids = await loadKnownPermitIds(client([{ permit_id: "p1" }], [{ portal_record_id: SAVED_BUILDING }]), "cred-1", "arlington-accela");
  assert.deepEqual([...ids], [SAVED_BUILDING]);
  assert.ok(filters.includes("permit_source_links.credential_id=cred-1"));
  assert.ok(filters.includes("permit_source_links.unseen_since is null"));
  assert.ok(filters.includes("permits.adapter_key=arlington-accela"));
  assert.ok(filters.includes("permits.removed_from_portal_at is null"));
  await assert.rejects(loadKnownPermitIds(client([], [], { message: "boom" }), "cred-1"));
});

test("discovery that lists everything marks the listing complete and finds new permits", async () => {
  const adapter = createArlingtonAdapter({
    transport: listingTransport({
      Building: [capRow("Building", "009BF", "A"), capRow("Building", "0NEW1", "B")],
      Zoning: [capRow("Zoning", "00DW4", "Z")],
    }),
    baseline: { checkpoint: savedCheckpoint(), knownIds: async () => new Set([SAVED_BUILDING, SAVED_ZONING]) },
  });
  const found = await adapter.discover();
  assert.equal(found.complete, true);
  assert.equal(found.records.length, 3);
  assert.deepEqual(found.reasons, []);
});

test("a short, empty, or partly read listing is flagged incomplete so nothing can be removed", async () => {
  const baseline = () => ({ checkpoint: savedCheckpoint(), knownIds: async () => new Set([SAVED_BUILDING, SAVED_ZONING]) });
  const portalChanged = () => new (require("../permit-sync/core/errors").PortalChangedError)("page did not load");

  // The portal itself reports a short list (a stored permit is missing): consistent counts, still not trusted.
  const short = await createArlingtonAdapter({
    transport: listingTransport({ Building: [capRow("Building", "0NEW1", "B")], Zoning: [capRow("Zoning", "00DW4", "Z")] }), baseline: baseline(),
  }).discover();
  assert.equal(short.complete, false);
  assert.ok(short.reasons.some((r) => /stored permit/.test(r)));
  assert.ok(short.records.some((r) => r.portal_record_id === "26REC-00000-0NEW1|Building"), "the new permit is still found");

  // An empty portal answer (zero rows, zero total) with permits on file.
  const empty = await createArlingtonAdapter({ transport: listingTransport({ Building: [], Zoning: [] }), baseline: baseline() }).discover();
  assert.equal(empty.complete, false);

  // Zoning never loads: its saved permits stay in the incremental pass, and new Building permits are still found.
  const noZoning = await createArlingtonAdapter({
    transport: listingTransport({ Building: [capRow("Building", "009BF", "A"), capRow("Building", "0NEW1", "B")], Zoning: [capRow("Zoning", "00DW4", "Z")] }, { fail: (m) => (m === "Zoning" ? portalChanged() : null) }),
    baseline: baseline(),
  }).discover();
  assert.equal(noZoning.complete, false);
  assert.equal(noZoning.fallback, false);
  assert.deepEqual(noZoning.records.map((r) => r.portal_record_id).sort(), [SAVED_BUILDING, SAVED_ZONING, "26REC-00000-0NEW1|Building"].sort());

  // Page 2 of Building fails after page 1 was read.
  const rows = Array.from({ length: 12 }, (_, i) => capRow("Building", `0B${String(i).padStart(3, "0")}`, `P${i}`));
  const page2 = await createArlingtonAdapter({
    transport: listingTransport({ Building: rows, Zoning: [capRow("Zoning", "00DW4", "Z")] }, { fail: (m, p) => (m === "Building" && p === 2 ? new Error("navigation timeout") : null) }),
    baseline: baseline(),
  }).discover();
  assert.equal(page2.complete, false);
  assert.ok(page2.records.some((r) => r.portal_record_id === SAVED_BUILDING), "saved Building permits stay in the pass");
  assert.ok(page2.records.length >= 11);

  // The stored-permit lookup fails: the listing cannot be checked, so it is not complete.
  const unknown = await createArlingtonAdapter({
    transport: listingTransport({ Building: [capRow("Building", "009BF", "A")], Zoning: [capRow("Zoning", "00DW4", "Z")] }),
    baseline: { checkpoint: savedCheckpoint(), knownIds: async () => { throw new Error("db down"); } },
  }).discover();
  assert.equal(unknown.complete, false);
  assert.ok(unknown.reasons.some((r) => /could not be checked/.test(r)));

  // A listing problem on every section falls back to the saved inventory and says so.
  const down = await createArlingtonAdapter({
    transport: listingTransport({}, { fail: () => portalChanged() }), baseline: baseline(),
  }).discover();
  assert.equal(down.fallback, true);
  assert.equal(down.complete, false);
  assert.deepEqual(down.records.map((r) => r.portal_record_id).sort(), [SAVED_BUILDING, SAVED_ZONING].sort());

  // With no saved inventory the original error stands, so the job fails instead of inventing a list.
  await assert.rejects(
    createArlingtonAdapter({ transport: listingTransport({}, { fail: () => portalChanged() }), baseline: { checkpoint: null, knownIds: async () => new Set() } }).discover(),
    (err) => err && err.code === "portal_changed",
  );

  // Session, rate-limit and guard errors are not listing problems: they abort the job.
  const { RateLimitedError, SessionEndedError } = require("../permit-sync/core/errors");
  await assert.rejects(createArlingtonAdapter({ transport: listingTransport({}, { fail: () => new RateLimitedError("slow", 30) }), baseline: baseline() }).discover(), (err) => err.code === "rate_limited");
  await assert.rejects(createArlingtonAdapter({ transport: listingTransport({}, { fail: () => new SessionEndedError() }), baseline: baseline() }).discover(), (err) => err.code === "session_ended");
});

test("worker + database: short, partial and failed listings never remove stored permits; a full one finds new permits", async () => {
  const { createDeepDb } = require("./helpers/permit-sync-deep");
  const { pgliteWorkerRpc } = require("./helpers/permit-sync-rpc");
  const { runOnce } = require("../permit-sync/core/worker");
  const { PortalChangedError } = require("../permit-sync/core/errors");
  const h = await createDeepDb();
  const adminId = "71000000-0000-4000-8000-000000000001";
  const ownerId = "71000000-0000-4000-8000-000000000002";
  const credId = "71000000-0000-4000-8000-0000000000a1";
  const envelope = '{"pc_v":"1","iv":"aXY=","at":"YXQ=","ct":"Y3Q="}';
  await h.db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4)`, [adminId, "a@test.invalid", ownerId, "o@test.invalid"]);
  await h.db.query(`INSERT INTO public.profiles (user_id) VALUES ($1), ($2) ON CONFLICT (user_id) DO NOTHING`, [adminId, ownerId]);
  await h.db.query(`INSERT INTO public.user_roles (user_id, role) VALUES ($1, 'admin')`, [adminId]);
  await h.db.query(
    `INSERT INTO public.portal_credentials (id, user_id, jurisdiction, portal_username, portal_password, permit_number) VALUES ($1, $2, 'Arlington County - Accela', 'arl-acct@example.test', $3, 'CTBO26-01812')`,
    [credId, ownerId, envelope],
  );
  const admin = (sql, params = []) => h.db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [adminId]);
    await tx.exec(`SET LOCAL ROLE authenticated`);
    return (await tx.query(sql, params)).rows;
  });
  await admin(`SELECT admin_set_permit_sync_source($1, 'arlington-accela', false, '{}'::jsonb)`, [credId]);
  await admin(
    `SELECT public.admin_set_permit_sync_schedule(p_credential_id => $1, p_enabled => true, p_schedule => $2::jsonb, p_deep_defaults => NULL, p_max_attempts => NULL)`,
    [credId, JSON.stringify({ frequency: "daily", time: "06:00", timezone: "America/New_York" })],
  );
  const rpc = pgliteWorkerRpc(h, { mode: "deep" });
  const knownIds = async () => new Set((await h.db.query(
    `SELECT p.portal_record_id FROM permits p JOIN permit_source_links l ON l.permit_id = p.id
      WHERE l.credential_id = $1 AND l.unseen_since IS NULL AND p.removed_from_portal_at IS NULL AND p.adapter_key = 'arlington-accela'`, [credId],
  )).rows.map((r) => r.portal_record_id));
  let inventory = null;
  async function scheduled(transport) {
    await h.db.query(`UPDATE permit_sync_sources SET schedule_enabled_at = now() - interval '1 day', last_scheduled_at = NULL WHERE credential_id = $1`, [credId]);
    assert.equal(await h.svc(`SELECT enqueue_permit_sync_runs()`), 1);
    const events = [];
    const logging = { ...rpc, log: async (...a) => { events.push(a[3]); return rpc.log(...a); } };
    const result = await runOnce({
      rpc: logging, workerId: "w1",
      openAdapter: async () => ({ adapter: createArlingtonAdapter({ transport, baseline: { checkpoint: inventory, knownIds } }), close: async () => {} }),
    });
    const job = (await h.db.query(`SELECT trigger, status, checkpoint FROM permit_sync_jobs ORDER BY created_at DESC LIMIT 1`)).rows[0];
    return { result, events, job };
  }
  const removed = () => h.count("permits", "removed_from_portal_at IS NOT NULL");
  const full = () => ({
    Building: [capRow("Building", "009BF", "A"), capRow("Building", "00B02", "B")],
    Zoning: [capRow("Zoning", "00DW4", "Z")],
  });

  // First listing: everything found, complete, nothing removed.
  const first = await scheduled(listingTransport(full()));
  assert.equal(first.job.trigger, "scheduled");
  assert.equal(first.result.metrics.discovery_complete, true);
  assert.equal(await h.count("permits"), 3);
  assert.equal(await removed(), 0);
  inventory = first.job.checkpoint;

  // The portal answers short but self-consistent (a glitch): flagged incomplete, nothing removed, history kept.
  const shortList = await scheduled(listingTransport({ Building: [capRow("Building", "009BF", "A")], Zoning: [capRow("Zoning", "00DW4", "Z")] }));
  assert.equal(shortList.result.metrics.discovery_complete, false);
  assert.equal(shortList.result.outcome, "completed_with_warnings");
  assert.ok(shortList.events.includes("discovery_incomplete"));
  assert.equal(await removed(), 0);
  assert.equal(await h.count("permits"), 3);

  // Zoning cannot be listed while Building has a new permit: the new permit is stored, nothing is removed.
  const grown = full();
  grown.Building.push(capRow("Building", "0NEW1", "C"));
  const partial = await scheduled(listingTransport(grown, { fail: (m) => (m === "Zoning" ? new PortalChangedError("Zoning did not open") : null) }));
  assert.equal(partial.result.metrics.discovery_complete, false);
  assert.equal(await h.count("permits"), 4, "the new Building permit was discovered");
  assert.equal(await removed(), 0);

  // Every listing fails: the saved inventory runs the incremental pass, the skip is recorded, nothing is removed.
  const down = await scheduled(listingTransport({}, { fail: () => new PortalChangedError("My Records did not open") }));
  assert.ok(down.events.includes("discovery_fallback"));
  assert.equal(down.result.metrics.discovery_source, "saved_inventory_fallback");
  assert.equal(down.result.metrics.discovery_complete, false);
  assert.equal(await removed(), 0);
  assert.equal(await h.count("permits"), 4);

  // A complete listing is trusted again, including the new permit.
  const recovered = await scheduled(listingTransport(grown));
  assert.equal(recovered.result.metrics.discovery_complete, true);
  assert.equal(await removed(), 0);
  assert.equal(await h.count("permits"), 4);
});

test("a rate-limited Arlington run records its cooldown, and a new job of the account waits it out (other adapters are untouched)", async () => {
  const { runJob } = require("../permit-sync/core/worker");
  const { RateLimitedError } = require("../permit-sync/core/errors");
  const { loadLatestCooldown, cooldownRemaining } = require("../permit-sync/adapters/arlington-accela/resume");
  const run = async (adapterKey) => {
    const calls = { heartbeat: [], finish: [] };
    const rpc = {
      heartbeat: async (...a) => { calls.heartbeat.push(a); return true; },
      finish: async (...a) => { calls.finish.push(a); },
      log: async () => {}, release: async () => false, progress: async () => {},
    };
    const t0 = Date.parse("2026-12-04T10:00:00.000Z");
    await runJob({
      job: { id: "j1", adapter_key: adapterKey, credential_id: "c1", attempt_count: 1, checkpoint: {} },
      rpc, workerId: "w", now: () => t0,
      openAdapter: async () => { throw new RateLimitedError("slow", 1800); },
    });
    return { calls, t0 };
  };
  const arl = await run("arlington-accela");
  const saved = arl.calls.heartbeat[0][3];
  assert.equal(saved.portal_cooldown_until, new Date(arl.t0 + 1800 * 1000).toISOString(), "the 30 minute wait is stored with the checkpoint");
  assert.equal(arl.calls.finish[0][3], "rate_limited");
  assert.equal(arl.calls.finish[0][7], 1800);
  const other = await run("dc-projectdox");
  assert.equal(other.calls.heartbeat[0][3].portal_cooldown_until, undefined, "other adapters keep their checkpoint as before");

  const rows = [{ checkpoint: { done: [] } }, { checkpoint: saved }];
  const chain = { select: () => chain, eq: () => chain, order: () => chain, limit: () => chain, then: (resolve) => resolve({ data: rows, error: null }) };
  const found = await loadLatestCooldown({ from: () => chain }, "c1");
  assert.equal(found.portal_cooldown_until, saved.portal_cooldown_until);
  assert.equal(cooldownRemaining(found, arl.t0 + 60000), 1740000);
  assert.equal(await loadLatestCooldown({ from: () => { throw new Error("down"); } }, "c1"), null);
});

test("processing status checks the stage link it clicked, not the next link still named Expand", () => {
  const transport = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  const body = transport.slice(transport.indexOf("async function expandProcessingStages("), transport.indexOf("async function createArlingtonLiveTransport("));
  assert.match(body, /attempted\.has\(entry\.name\)/);
  assert.equal(/target\.(click|evaluate)\(/.test(body), false);
});

/**
 * A Processing Status table whose table is rebuilt from scratch after each Expand click, as the portal's
 * postback does. The clicked link element is then detached, and only the stage name finds the stage again.
 * `stuck` names stages that never open.
 */
function processingStatusHtml() {
  return `<!doctype html><body>
    <div>More Details <a href="#" id="more">Expand</a></div>
    <div id="ps"></div>
    <script>
      window.opened = new Set();
      window.clicks = [];
      window.stuck = new Set();
      const names = ["Application Submittal", "Completeness Check", "Plan Review", "Final Review", "Issuance"];
      function render() {
        document.getElementById("ps").innerHTML = "<table>" + names.map((n) => {
          const open = window.opened.has(n);
          return "<tbody><tr><td><a href='#' data-stage='" + n + "'>" + (open ? "Collapse" : "Expand") + "</a></td><td>" + n + "</td></tr>"
            + (open && n === "Application Submittal" ? "<tr><td colspan='2'>Due on 12/31/9999, assigned to OnBase Plan Review Marked as In Progress</td></tr>" : "")
            + "</tbody>";
        }).join("") + "</table>";
      }
      document.addEventListener("click", (event) => {
        const a = event.target.closest("a[data-stage]");
        if (!a) { window.clicks.push("other"); return; }
        event.preventDefault();
        const stage = a.getAttribute("data-stage");
        window.clicks.push(stage);
        if (window.stuck.has(stage) || a.textContent.trim() !== "Expand") return;
        window.opened.add(stage);
        setTimeout(render, 60);
      });
      render();
    </script></body>`;
}

describe("Processing Status stage expansion (Chromium)", () => {
  let browser;
  before(async () => { browser = await chromium.launch().catch(() => null); });
  after(async () => { if (browser) await browser.close(); });

  test("each stage is found again by name after the table reloads, so the section is read as fully expanded", async (t) => {
    if (!browser) return t.skip("Chromium is not installed");
    const page = await browser.newPage();
    await page.setContent(processingStatusHtml());
    const expanded = await expandProcessingStages(page);
    const clicks = await page.evaluate(() => window.clicks);
    const labels = await page.evaluate(() => [...document.querySelectorAll("a[data-stage]")].map((a) => a.textContent.trim()));
    await page.close();
    assert.equal(expanded, true);
    assert.deepEqual(clicks, ["Application Submittal", "Completeness Check", "Plan Review", "Final Review", "Issuance"], "each stage is clicked once and nothing outside Processing Status");
    assert.deepEqual(labels, ["Collapse", "Collapse", "Collapse", "Collapse", "Collapse"]);
  });

  test("a stage that really does not open is skipped, the others still open, and the section stays partial", async (t) => {
    if (!browser) return t.skip("Chromium is not installed");
    const page = await browser.newPage();
    await page.setContent(processingStatusHtml());
    await page.evaluate(() => window.stuck.add("Plan Review"));
    const expanded = await expandProcessingStages(page);
    const opened = await page.evaluate(() => [...window.opened]);
    await page.close();
    assert.equal(expanded, false);
    assert.deepEqual(opened, ["Application Submittal", "Completeness Check", "Final Review", "Issuance"]);
  });

  test("stages that already read Collapse are not clicked again", async (t) => {
    if (!browser) return t.skip("Chromium is not installed");
    const page = await browser.newPage();
    await page.setContent(processingStatusHtml());
    await page.evaluate(() => { window.opened.add("Application Submittal"); render(); });
    const expanded = await expandProcessingStages(page);
    const clicks = await page.evaluate(() => window.clicks);
    await page.close();
    assert.equal(expanded, true);
    assert.equal(clicks.includes("Application Submittal"), false);
  });
});

/** A Playwright page stand-in for the record-opening path: the direct cap URL does not show the record. */
function myRecordsPage({ lists }) {
  const state = { url: "about:blank", lists: lists[0], gotos: [] };
  let loads = 0;
  const page = {
    on() {}, async route() {}, async title() { return ""; }, frames() { return []; }, url() { return state.url; },
    async goto(url) {
      state.url = url;
      state.gotos.push(url);
      if (/MyRecordsCap\.aspx/.test(url)) { state.lists = lists[Math.min(loads, lists.length - 1)]; loads += 1; }
    },
    locator() {
      return { first: () => ({ count: async () => 1, fill: async () => {}, click: async () => { state.url = "https://aca-prod.accela.com/ARLINGTONCO/Dashboard.aspx"; } }) };
    },
    async waitForURL() {}, async waitForTimeout() {},
    async waitForFunction() { throw new Error("Timeout 8000ms exceeded"); },
    async evaluate(fn, arg) {
      const src = String(fn);
      if (src.includes('return "missing"')) return state.lists.includes(arg) ? "open" : "missing";
      if (src.includes("function section")) return false;
      if (src.includes("gdvPermitList")) return state.lists.length > 0;
      return false;
    },
  };
  const transport = createArlingtonLiveTransport({
    launchContext: async () => ({ context: { newPage: async () => page, cookies: async () => [] }, close: async () => {} }),
    username: "acct", password: "pw",
    env: { PERMIT_SYNC_ARLINGTON_MIN_INTERVAL_MS: "0", PERMIT_SYNC_ARLINGTON_MAX_INTERVAL_MS: "0" },
  });
  return { transport, state };
}

test("My Records with no record lists ends the run as a lost session, not a permit missing from My Records", async () => {
  const record = { portal_record_id: "22BG2-00000-01J2X|Building", fields: { permit_number: "B2201029" } };

  const lost = myRecordsPage({ lists: [[], []] });
  const err = await (await lost.transport).focusRecord(record).catch((e) => e);
  assert.equal(err.code, "session_ended");
  assert.equal(err.message, "Accela My Records showed no record lists");
  assert.equal(lost.state.gotos.filter((u) => /MyRecordsCap\.aspx/.test(u)).length, 2, "My Records is reloaded once before the run ends");

  const zoningOnly = myRecordsPage({ lists: [["Zoning"]] });
  const missing = await (await zoningOnly.transport).focusRecord(record).catch((e) => e);
  assert.equal(missing.code, "portal_changed", "a list without this module stays a permit failure");
  assert.equal(missing.message, "Building was not on My Records");
  assert.equal(zoningOnly.state.gotos.filter((u) => /MyRecordsCap\.aspx/.test(u)).length, 1);

  const { SessionEndedError } = require("../permit-sync/core/errors");
  const adapter = createArlingtonAdapter({ transport: { async readPermit() { throw new SessionEndedError("Accela My Records showed no record lists"); } } });
  await assert.rejects(adapter.fetchPermit(record), (e) => e.code === "session_ended", "no all-failed batch is applied for a lost session");
  const capture = createArlingtonFileCapture({
    transport: { async focusRecord() { throw new SessionEndedError("Accela My Records showed no record lists"); }, async downloadDocument() {} },
    repo: { async documents() { return []; } }, storage: {}, env: {},
  });
  await assert.rejects(capture({ result: { permit_id: "p" }, batch: listingBatch([]), job: { id: "j" }, record }), (e) => e.code === "session_ended");
});

/** A Playwright page stand-in for login: the form shows on the given load numbers, and Sign In lands on the given page. */
function loginPage({ formOnLoads, afterSignIn = "https://aca-prod.accela.com/ARLINGTONCO/Dashboard.aspx" }) {
  const state = { url: "about:blank", loads: 0, gotos: [], logs: [], filled: 0 };
  const page = {
    on() {}, async route() {}, frames() { return []; }, url() { return state.url; },
    async title() { return "Please wait"; },
    async goto(url) { state.loads += 1; state.gotos.push(url); state.url = `${url}?token=secret-token#frag`; },
    locator() {
      const here = formOnLoads.includes(state.loads);
      return { first: () => ({ count: async () => (here ? 1 : 0), fill: async () => { state.filled += 1; }, click: async () => { state.url = afterSignIn; } }) };
    },
    async waitForURL() {}, async waitForTimeout() {},
    async evaluate() { return false; },
  };
  const transport = createArlingtonLiveTransport({
    launchContext: async () => ({ context: { newPage: async () => page, cookies: async () => [] }, close: async () => {} }),
    username: "acct", password: "pw-secret",
    log: (event) => state.logs.push(event),
    env: {
      PERMIT_SYNC_ARLINGTON_MIN_INTERVAL_MS: "0", PERMIT_SYNC_ARLINGTON_MAX_INTERVAL_MS: "0",
      PERMIT_SYNC_ARLINGTON_LOGIN_FORM_WAIT_MS: "0", PERMIT_SYNC_ARLINGTON_LOGIN_RETRY_WAIT_MS: "0",
    },
  });
  return { transport, state };
}

test("a missing Accela login form is reloaded and the login continues when the form shows up", async () => {
  const run = loginPage({ formOnLoads: [2] });
  await run.transport;
  assert.equal(run.state.loads, 2, "the login page is loaded again once");
  assert.equal(run.state.filled, 2, "the credentials were filled after the retry");
  assert.deepEqual(run.state.logs.filter((e) => e.code === "login_form_missing").map((e) => e.attempt), [1]);
  assert.ok(run.state.logs.some((e) => e.code === "login_ok"));
});

test("a login form that never shows is a transient portal error with the page recorded, not an auth failure", async () => {
  const { classify } = require("../permit-sync/core/errors");
  const run = loginPage({ formOnLoads: [] });
  const err = await run.transport.then(() => null, (e) => e);
  assert.ok(err, "the login failed");
  assert.equal(err.code, "transient");
  assert.notEqual(err.code, "auth_failed", "only auth_failed counts toward pausing the source");
  assert.equal(classify(err).retryable, true);
  assert.equal(run.state.loads, 3, "the login page is tried three times");
  assert.match(err.message, /Accela login form was not found after 3 tries/);
  assert.match(err.message, /https:\/\/aca-prod\.accela\.com\/ARLINGTONCO\/Login\.aspx/);
  assert.match(err.message, /Please wait/);
  const text = JSON.stringify([err.message, run.state.logs]);
  assert.equal(/secret|token|frag|acct/.test(text), false, "no credential or query string is recorded");
  assert.equal(run.state.filled, 0);
});

test("a wrong Accela password still fails as an auth failure", async () => {
  const { classify } = require("../permit-sync/core/errors");
  const run = loginPage({ formOnLoads: [1], afterSignIn: "https://aca-prod.accela.com/ARLINGTONCO/Login.aspx" });
  const err = await run.transport.then(() => null, (e) => e);
  assert.equal(err.code, "auth_failed");
  assert.equal(err.message, "Accela login did not leave the login page");
  assert.equal(classify(err).code, "auth_failed");
  assert.equal(run.state.loads, 1, "a refused password is not retried");
});

// ---- Arlington fixes A-G: record header, Plan Review folders, dates, duplicates, comment ids, revisions, history ----

const COFO_HEADER = `<div><h1>Record COFO25-00233:</h1><div>Certificate of Occupancy</div><div>Record Status: Awaiting Inspection</div><div>Expiration Date: 05/29/2027</div>
  <div class="menu">Record Info Payments Conditions 1 Plan Review</div><span>Expired</span></div>`;

test("A: the header reads Awaiting Inspection and the record title, never the Expired text elsewhere on the page", () => {
  const header = parse.parseRecordHeader(COFO_HEADER);
  assert.equal(header.permitNumber, "COFO25-00233");
  assert.equal(header.statusRaw, "Awaiting Inspection");
  assert.equal(header.title, "Certificate of Occupancy");
  assert.equal(header.expirationRaw, "05/29/2027");
  assert.ok(parse.STATUS_PHRASES.includes("Awaiting Inspection"));
  assert.equal(norm.mapStatus("Awaiting Inspection"), "inspection");
  assert.notEqual(norm.mapStatus(header.statusRaw), "expired");
  // A status this list does not know is the portal's own wording, not a phrase found later on the page.
  assert.equal(parse.parseRecordHeader("<div>Record B2201028: Building Permit Record Status: Ready To Issue Expiration Date: 01/02/2027 Expired</div>").statusRaw, "Ready To Issue");
  assert.equal(parse.parseRecordHeader("<div>Record CTBO26-01812: Record Status: Issued Awaiting Inspection</div>").statusRaw, "Issued Awaiting Inspection");
});

test("A: the module and the record title reach the stored header and the permit fields, and menu text is not a description", async () => {
  const transport = {
    async listRecords() { return { rows: [], total: 0, pageSize: 10 }; },
    async readPermit() {
      return {
        module: "Zoning",
        header: parse.parseRecordHeader(COFO_HEADER),
        info: parse.parseInfoFields(`<div>Work Location</div><div>4834 LANGSTON BLVD, ARLINGTON, VA 22207</div><div>Project Description</div><div>Valuation Calculator</div><div>Payments</div><div>Record Details</div>`),
        workflow: { recognized: true, expanded: true, stages: [{ name: "Inspection", previouslyActive: false, children: [] }] },
        reviews: { present: false, rows: [] },
        files: { read: true, complete: true, folders: [], documents: [] },
      };
    },
  };
  const { sections } = await createArlingtonAdapter({ transport }).fetchPermit({ portal_record_id: "25REC-00000-0080Q|Zoning", fields: {} });
  assert.equal(sections.status.raw.header.module, "Zoning");
  assert.equal(sections.status.fields.status, "inspection");
  assert.equal(sections.status.fields.title, "Certificate of Occupancy");
  assert.equal(sections.info.fields.title, "Certificate of Occupancy");
  assert.equal(sections.info.fields.description, null);
  assert.equal(parse.MENU_VALUE.test("Valuation Calculator, Payments"), true);
  assert.equal(parse.MENU_VALUE.test("Conditions 1, Plan Review"), true);
  assert.equal(parse.MENU_VALUE.test("Install a new rooftop unit"), false);
  assert.equal(parse.parseInfoFields(`<div>Project Description</div><div>Valuation Calculator</div><div>Payments</div><div>Owner</div><div>ACME LLC</div>`).some((f) => f.label === "Project Description"), false);
});

function planReviewPage() {
  const planRows = Array.from({ length: 75 }, (_, i) => `<tr><td></td><td>Sheet ${i + 1}.pdf</td><td>Architectural (CO)</td><td>Certified Parking Plan</td><td></td><td>${i === 0 ? "Rev 2" : "1"}</td><td></td><td><input class="img-button docaction" title="Download" name="${2437108 + i}"></td></tr>`).join("");
  const supporting = [
    ["CO_Report_for_TempCOs_on_all_types_20260202_141928.pdf", "Temporary Certificate of Occupancy", "2/2/2026", "30726217"],
    ["COFO25-00233_Fee Calc.docx", "Document", "3/10/2026", "30921731"],
    ["CO_Report_for_TempCOs_on_all_types_20260402_061230.pdf", "Temporary Certificate of Occupancy", "4/2/2026", "31041874"],
    ["CO_Report_for_TempCOs_on_all_types_20260720_170954.pdf", "Temporary Certificate of Occupancy", "7/20/2026", "31668366"],
    ["CO_Report_for_TempCOs_on_all_types_20260831_162108.pdf", "Temporary Certificate of Occupancy", "8/31/2026", "32052682"],
    ["CO_Report_for_TempCOs_on_all_types_20261118_065034.pdf", "Temporary Certificate of Occupancy", "11/18/2026", "32487270"],
  ].map(([n, t, d, id]) => `<tr><td>${n}</td><td>${t}</td><td>${d}</td><td><input class="img-button filedelete" type="image" name="Delete${id}" title="Delete..."></td></tr>`).join("");
  const plan = `<table id="docset"><thead><tr><th>File Actions</th><th>Name</th><th>Discipline Select a discipline</th><th>Sheet Type</th><th>Description</th><th>Revision</th><th>Upload Status</th><th>Actions</th></tr></thead><tbody>${planRows}</tbody></table>`;
  const required = `<table id="RequiredDocuments"><thead><tr><th>Name</th><th>Document Type</th><th>Date</th><th>Actions</th></tr></thead><tbody>${supporting}</tbody></table>`;
  return { plan, required };
}

test("B: only the visible grid is read, so Plan Set is 75 and the 6 Supporting Documents are Delete-only rows of their own", () => {
  const { plan, required } = planReviewPage();
  // Plan Set tab: #RequiredDocuments is in the page but hidden, so the transport passes only #docset.
  const planSet = parse.parseEplanDocuments(plan);
  assert.equal(planSet.length, 75);
  assert.equal(planSet.every((d) => d.downloadable && d.plandocid && !d.supporting), true);
  // Parsing both tables together is what produced 81; each row says which table it came from.
  const both = parse.parseEplanDocuments(plan + required);
  assert.equal(both.length, 81);
  assert.equal(both.filter((d) => d.table === "docset").length, 75);
  const supporting = parse.parseEplanDocuments(required);
  assert.equal(supporting.length, 6);
  assert.equal(supporting.every((d) => d.supporting === true && d.downloadable === false && d.plandocid === null && /^\d{8}$/.test(d.deleteId)), true);
  assert.equal(supporting[1].name, "COFO25-00233_Fee Calc.docx");
  assert.equal(supporting[1].documentType, "Document");
  assert.equal(supporting[1].rawDate, "3/10/2026");
  // The portal-limited rows are stored as not downloadable, in their own folder.
  const built = norm.fileItems({
    folders: [
      { key: "eplan:plans:plan-set-documents", name: "Plan Set Documents", parent: "eplan:plans", filesCount: 75, downloadable: true },
      { key: "eplan:plans:supporting-documents", name: "Supporting Documents", parent: "eplan:plans", filesCount: 6, downloadable: false },
    ],
    documents: supporting.map((d) => ({
      portalFileId: `eplan-listed:eplan:plans:supporting-documents:${d.deleteId}`, folderKey: "eplan:plans:supporting-documents", folderName: "Supporting Documents",
      name: d.name, rawDate: d.rawDate, dateKind: "accela", downloadable: d.downloadable, kind: "Supporting Documents (portal_no_download_control: Delete only, no Download)",
    })),
  });
  assert.equal(built.documents.length, 6);
  assert.equal(built.documents.every((d) => d.fields.download_permitted === false && d.fields.folder_name === "Supporting Documents"), true);
  assert.match(built.documents[0].fields.file_status, /portal_no_download_control/);
  assert.equal(built.folders.find((f) => f.key === "eplan:plans:supporting-documents").fields.download_permitted, false);
  assert.equal(built.folders.find((f) => f.key === "eplan:plans:plan-set-documents").fields.files_count, 75);
});

test("B: the live reader scopes document rows to the visible table and keeps Supporting Documents in a folder of their own", () => {
  const source = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.match(source, /async function visibleGridHtml\(frame\)/);
  assert.match(source, /parseEplanDocuments\(await visibleGridHtml\(frame\)\)/);
  assert.equal(/parseEplanDocuments\(html\)/.test(source), false, "no document parse reads the whole page");
  assert.match(source, /childReads\.length/);
  assert.match(source, /SUPPORTING_NO_DOWNLOAD/);
});

test("C: Accela and Plan Review dates are M/D/YYYY and are never swapped to D/M", () => {
  assert.equal(accelaDate("4/2/2026"), "2026-04-02");
  assert.equal(accelaDate("3/10/2026"), "2026-03-10");
  assert.equal(accelaDate("12/2/2025"), "2025-12-02");
  assert.equal(accelaDate("04/15/2025"), "2025-04-15");
  // The same text read as D/M is a different day: the grid-only reader must be named to get that.
  assert.equal(eplanGridDate("4/2/2026"), "2026-02-04");
  assert.equal(eplanGridDate("12/31/2026"), "2026-12-31", "a month-31 value can only be M/D");
  const built = norm.fileItems({
    folders: [],
    documents: [
      { portalFileId: "eplan-listed:a:1", folderKey: "a", folderName: "Supporting Documents", name: "a.pdf", rawDate: "3/10/2026", dateKind: "accela", downloadable: false },
      { portalFileId: "eplan:2", folderKey: "b", folderName: "Review Results & Mark-ups", name: "Review Results Letter - 12/2/2025", rawDate: "12/2/2025", dateKind: "accela", downloadable: true },
      { portalFileId: "eplan:3", folderKey: "b", folderName: "Review Results & Mark-ups", name: "Review Results Letter - 4/15/2025", rawDate: "4/15/2025", dateKind: "accela", downloadable: true },
    ],
  });
  assert.deepEqual(built.documents.map((d) => d.fields.uploaded_at), ["2026-03-10", "2025-12-02", "2025-04-15"]);
  const source = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.equal(/Review Results & Mark-ups", folderKey: "eplan:results", folderName: "Review Results & Mark-ups", parent: "eplan", dateKind: "eplan-grid"/.test(source), false);
});

test("D: two Review Results with one name and one date stay two stored rows", () => {
  const html = `<table id="docset"><thead><tr><th>File Actions</th><th>Name</th><th>Document Date</th><th>Download</th></tr></thead><tbody>
    <tr><td></td><td>Review Results Letter - 4834 LANGSTON BLVD (COFO25-00233) - 4/15/2025</td><td>4/15/2025</td><td><input title="Download" name="2440582"></td></tr>
    <tr><td></td><td>Review Results Letter - 4834 LANGSTON BLVD (COFO25-00233) - 12/2/2025</td><td>12/2/2025</td><td><input title="Download" name="2638580"></td></tr>
    <tr><td></td><td>Review Results Letter - 4834 LANGSTON BLVD (COFO25-00233) - 12/2/2025</td><td>12/2/2025</td><td><input title="Download" name="2638581"></td></tr></tbody></table>`;
  const rows = parse.parseEplanDocuments(html);
  assert.equal(rows.length, 3);
  const built = norm.fileItems({
    folders: [{ key: "eplan:results", name: "Review Results & Mark-ups", parent: "eplan", filesCount: 3, downloadable: true }],
    documents: rows.map((r) => ({ portalFileId: `eplan:${r.plandocid}`, folderKey: "eplan:results", folderName: "Review Results & Mark-ups", name: r.name, rawDate: r.rawDate, dateKind: "accela", downloadable: r.downloadable })),
  });
  assert.equal(built.documents.length, 3);
  assert.equal(new Set(built.documents.map((d) => d.key)).size, 3);
  assert.equal(built.documents.filter((d) => d.fields.uploaded_at === "2025-12-02").length, 2);
  // Accela attachments with one name and one date are keyed by their own event target.
  const attachments = parse.parseAccelaAttachments(`<table>
    <tr><td><a href="javascript:__doPostBack('attachmentList$gdvAttachmentList$ctl03$lnkFileName','')">Review Results Letter - 12/2/2025</a></td><td>12/02/2025</td><td>128.99 KB</td></tr>
    <tr><td><a href="javascript:__doPostBack('attachmentList$gdvAttachmentList$ctl04$lnkFileName','')">Review Results Letter - 12/2/2025</a></td><td>12/02/2025</td><td>128.99 KB</td></tr></table>`);
  assert.equal(attachments.rows.length, 2);
  assert.notEqual(attachments.rows[0].eventTarget, attachments.rows[1].eventTarget);
});

test("E: review comments keep the portal's own ids, cycle and VOID status", async () => {
  assert.deepEqual(["CPHD-PT-1", "Z-PT-2", "CPHD-PT-6", "DHS-EH-1", "CB-12"].map((id) => parse.COMMENT_ID.exec(`${id} Open`)[1]), ["CPHD-PT-1", "Z-PT-2", "CPHD-PT-6", "DHS-EH-1", "CB-12"]);
  const html = `<table id="TableComments"><thead><tr><th>ID</th><th>Review Group</th><th>Sheet</th><th>Comment</th><th>Status</th></tr></thead><tbody>
    <tr><td>CPHD-PT-3</td><td>ISD - Permit Specialist</td><td>Project Comment</td><td>Cycle 2 Please revise</td><td>Open</td></tr>
    <tr><td>DHS-EH-1</td><td>Environmental Health</td><td>A-101</td><td>Cycle 3 Voided by reviewer</td><td>VOID Open</td></tr></tbody></table>
    <table id="docset"><tr><td>A-101</td><td>Sheet.pdf</td></tr></table>`;
  const rows = parse.parseReviewComments(html);
  assert.deepEqual(rows.map((r) => r.id), ["CPHD-PT-3", "DHS-EH-1"]);
  assert.deepEqual(rows.map((r) => r.status), ["Open", "VOID"]);
  const items = norm.reviewItems(rows);
  assert.deepEqual(items.map((i) => i.key), ["CPHD-PT-3", "DHS-EH-1"]);
  assert.equal(items[1].fields.status, "VOID");
  assert.equal(items[0].fields.cycle, 2);
  assert.equal(items[1].fields.cycle, 3);
  assert.equal(items[1].fields.comment_type, "DHS-EH-1");
  assert.equal(norm.reviewItems([{ id: "X-1", status: "VOID Open", body: "b", cycle: "Cycle 2" }])[0].fields.status, "VOID");
  assert.equal(norm.reviewItems([{ id: "X-1", status: "Resolved", body: "b", cycle: "Cycle 2" }])[0].fields.cycle, 2);
  const source = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.match(source, /row\.CommentID \|\|/);
  assert.match(source, /ReviewCycle/);
});

test("F: the plan set revision label reaches the version field", () => {
  const { plan } = planReviewPage();
  const rows = parse.parseEplanDocuments(plan);
  assert.equal(rows[0].revision, 2, "Rev 2 in the Revision column");
  assert.equal(rows[1].revision, 1);
  const labelled = parse.parseEplanDocuments(`<table><tr><td>Plans.pdf</td><td>Rev 3</td><td><input title="Download" name="2437109"></td></tr></table>`);
  assert.equal(labelled[0].revision, 3);
  assert.equal(parse.parseEplanDocuments(`<table><tr><td>Plans.pdf</td><td><input title="Download" name="2437109"></td></tr></table>`)[0].revision, null);
  const built = norm.fileItems({ folders: [], documents: [{ portalFileId: "eplan:2437108", folderKey: "p", folderName: "Plan Set Documents", name: "Sheet 1.pdf", downloadable: true, revision: rows[0].revision }] });
  assert.equal(built.documents[0].fields.version, 2);
});

test("G: Review Status & History keeps every cycle row, reads the dates M/D and stores it as workflow rows", async () => {
  const page1 = `<table id="TableHistory"><thead><tr><th>Review Cycle #</th><th>Review Group</th><th>Decision</th></tr></thead><tbody>
    <tr><td colspan="3">Review Cycle 2: 12/30/2025 - 1/5/2026 (Complete)</td></tr>
    <tr><td>2</td><td>Zoning Permit Tech</td><td>Accepted</td></tr>
    <tr><td>2</td><td>Zoning Permit Tech</td><td>Accepted</td></tr>
    <tr><td colspan="3">Review Cycle 1: 12/23/2025 - 12/29/2025 (Complete)</td></tr>
    <tr><td>1</td><td>ISD - Permit Specialist: Intake</td><td>Accepted</td></tr>
    <tr><td>1</td><td>Zoning - Permit Specialist: Intake</td><td>Accepted</td></tr></tbody></table>`;
  const rows = parse.parseReviewHistory(page1);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.cycle), [2, 2, 1, 1]);
  assert.equal(rows[0].startRaw, "12/30/2025");
  assert.equal(rows[0].endRaw, "1/5/2026");
  assert.equal(rows[0].cycleStatus, "Complete");
  assert.equal(parse.parseReviewHistory(`<table id="TableHistory"><tr><td>Loading...</td></tr></table>`).length, 0);
  // A later page continues a cycle whose heading was on the page before.
  const page2 = parse.parseReviewHistory(`<table id="TableHistory"><tr><td>3</td><td>Fire Prevention</td><td>Revisions Required</td></tr></table>`);
  assert.equal(page2[0].startRaw, null);
  const merged = parse.fillCycleDates([...parse.parseReviewHistory(`<table id="TableHistory"><tr><td>Review Cycle 3: 1/6/2026 - 1/9/2026 (Complete)</td></tr><tr><td>3</td><td>Building</td><td>Accepted</td></tr></table>`), ...page2]);
  assert.equal(merged[1].startRaw, "1/6/2026");

  const items = norm.reviewHistoryItems(rows);
  assert.equal(items.length, 4);
  assert.equal(new Set(items.map((i) => i.key)).size, 4, "two identical rows are two rows");
  assert.equal(items[0].fields.subtype, "Review Status & History");
  assert.equal(items[0].fields.state, "Accepted");
  assert.equal(items[0].fields.version_num, 2);
  assert.equal(items[0].fields.started_at, "2025-12-30");
  assert.equal(items[0].fields.completed_at, "2026-01-05");

  const make = (reviewHistory) => createArlingtonAdapter({
    transport: {
      async listRecords() { return { rows: [], total: 0, pageSize: 10 }; },
      async readPermit() {
        return {
          module: "Zoning", header: { statusRaw: "Issued" }, info: [],
          workflow: { recognized: true, expanded: true, stages: [{ name: "Plan Review", previouslyActive: false, children: [] }] },
          reviews: { present: false, rows: [] }, reviewHistory,
          files: { read: true, complete: true, folders: [], documents: [] },
        };
      },
    },
  }).fetchPermit({ portal_record_id: "25REC-00000-0080Q|Zoning", fields: {} });
  const read = (await make({ read: true, rows })).sections.workflows;
  assert.equal(read.status, "ok");
  assert.equal(read.tables.permit_workflows.length, 1 + 4);
  // Plan Review that did not open keeps what is stored: the section is partial and its rows are not removed.
  const missed = (await make({ read: false, rows: [], error: "plan review gateway" })).sections.workflows;
  assert.equal(missed.status, "partial");
  assert.match(missed.error, /plan review gateway/);
  assert.equal(missed.tables.permit_workflows.length, 1);
  // A read that says nothing about history (an older transport) changes nothing.
  assert.equal((await make(undefined)).sections.workflows.status, "ok");
  const source = fs.readFileSync(path.join(__dirname, "../permit-sync/adapters/arlington-accela/live-transport.js"), "utf8");
  assert.match(source, /async function readReviewHistory\(frame\)/);
  assert.match(source, /TableHistory_next/);
});

// ---- Cloudflare challenge: diagnostics, escalating cooldown, first record opened from My Records ----

const CF_RECORD = { portal_record_id: "22BG2-00000-01J2X|Building", fields: { permit_number: "B2201029" } };
const CF_RECORD_2 = { portal_record_id: "22BG2-00000-01J3Y|Building", fields: { permit_number: "B2201030" } };
const CF_LIST_HTML = `<div>Showing 1-2 of 2</div><table>
  <tr><td><a href="/ARLINGTONCO/Cap/CapDetail.aspx?Module=Building&capID1=22BG2&capID2=00000&capID3=01J2X">B2201029</a></td><td>Issued</td></tr>
  <tr><td><a href="/ARLINGTONCO/Cap/CapDetail.aspx?Module=Building&capID1=22BG2&capID2=00000&capID3=01J3Y">B2201030</a></td><td>Issued</td></tr>
</table>`;

/**
 * A Playwright page stand-in for login, My Records and a record page. `linkFound` = the record number link is on
 * the list; `title(url)` = the page title; `frames` = child frame addresses; `status` = document response status.
 */
function recordFlowPage({ linkFound = true, title = () => "Record", frames = () => [], status = 200, env = {}, challengeStrikes = 0, random } = {}) {
  const { capUrl } = require("../permit-sync/adapters/arlington-accela/live-transport");
  const state = { url: "about:blank", gotos: [], clicks: [], waits: [], logs: [], open: false, onResponse: null };
  const mainFrame = { url: () => state.url };
  const respond = (url) => {
    if (state.onResponse) state.onResponse({ status: () => status, url: () => url, headers: () => ({}), request: () => ({ resourceType: () => "document", frame: () => mainFrame }) });
  };
  const page = {
    on(name, fn) { if (name === "response") state.onResponse = fn; },
    async route() {},
    mainFrame: () => mainFrame,
    async title() { return title(state.url); },
    frames() { return [mainFrame, ...frames(state.url).map((u) => ({ url: () => u }))]; },
    url() { return state.url; },
    async goto(url) {
      state.url = url;
      state.gotos.push(url);
      state.open = /CapDetail\.aspx/.test(url);
      respond(url);
    },
    locator() {
      return { first: () => ({ count: async () => 1, fill: async () => {}, click: async () => { state.url = "https://aca-prod.accela.com/ARLINGTONCO/Dashboard.aspx"; } }) };
    },
    async waitForURL() {}, async waitForNavigation() {},
    async waitForTimeout(ms) { state.waits.push(ms); },
    async waitForFunction() { return true; },
    async evaluate(fn) {
      const src = String(fn);
      if (src.includes('return "missing"')) return "open";
      if (src.includes("innerHTML")) return CF_LIST_HTML;
      if (src.includes("includes(wanted)")) return state.open;
      if (src.includes("function section")) return false;
      if (src.includes("gdvPermitList")) return true;
      return false;
    },
    async evaluateHandle(fn, arg) {
      const link = {
        async scrollIntoViewIfNeeded() {},
        async click() {
          state.clicks.push(arg.number);
          const rec = [CF_RECORD, CF_RECORD_2].find((r) => r.fields.permit_number === arg.number);
          state.url = capUrl(rec.portal_record_id);
          state.open = true;
          respond(state.url);
        },
        async dispose() {},
      };
      return { asElement: () => (linkFound ? link : null), async dispose() {} };
    },
  };
  const transport = createArlingtonLiveTransport({
    launchContext: async () => ({ context: { newPage: async () => page, cookies: async () => [] }, close: async () => {} }),
    username: "acct-user", password: "pw-secret",
    log: (event) => state.logs.push(event),
    env: { PERMIT_SYNC_ARLINGTON_MIN_INTERVAL_MS: "0", PERMIT_SYNC_ARLINGTON_MAX_INTERVAL_MS: "0", ...env },
    challengeStrikes,
    ...(random ? { random } : {}),
  });
  return { transport, state };
}

test("challenge cooldown escalates 2 h, 4 h, then 8 h, and the streak comes from this job or the newest recent job", async () => {
  const { challengeCooldownSeconds, challengeStreak, loadChallengeStreak, CHALLENGE_COOLDOWN_SECONDS } = require("../permit-sync/adapters/arlington-accela/resume");
  assert.deepEqual([...CHALLENGE_COOLDOWN_SECONDS], [7200, 14400, 28800]);
  assert.deepEqual([1, 2, 3, 4, 9].map(challengeCooldownSeconds), [7200, 14400, 28800, 28800, 28800]);
  assert.equal(challengeCooldownSeconds(0), 7200);

  const job = { id: "j-now", credential_id: "c1", checkpoint: {} };
  assert.equal(challengeStreak(job, []), 0, "no challenge on record");
  assert.equal(challengeStreak({ ...job, checkpoint: { portal_challenge_strikes: 2 } }, []), 2, "this job's own earlier attempts");
  assert.equal(challengeStreak(job, [
    { id: "j-now", status: "running", checkpoint: {} },
    { id: "j-old", status: "failed", error_code: "rate_limited", checkpoint: { portal_challenge_strikes: 3 } },
  ]), 3, "the newest earlier job that recorded a streak");
  assert.equal(challengeStreak(job, [
    { id: "j-ok", status: "completed_with_warnings", checkpoint: { portal_challenge_strikes: 1 } },
    { id: "j-old", status: "failed", error_code: "rate_limited", checkpoint: { portal_challenge_strikes: 3 } },
  ]), 0, "a job that finished after the challenges ends the streak");
  assert.equal(challengeStreak(job, [{ id: "j-legacy", status: "failed", error_code: "rate_limited", checkpoint: { portal_cooldown_until: "2026-12-07T23:00:00Z" } }]), 1,
    "a rate-limited job from before challenges were counted counts as one");
  assert.equal(challengeStreak(job, [{ id: "j-auth", status: "failed", error_code: "auth_failed", checkpoint: {} }]), 0);

  const rows = [{ id: "j-old", status: "failed", error_code: "rate_limited", checkpoint: { portal_challenge_strikes: 2 } }];
  const chain = { select: () => chain, eq: () => chain, order: () => chain, limit: () => chain, then: (resolve) => resolve({ data: rows, error: null }) };
  assert.equal(await loadChallengeStreak({ from: () => chain }, job), 2);
  assert.equal(await loadChallengeStreak({ from: () => { throw new Error("down"); } }, { ...job, checkpoint: { portal_challenge_strikes: 1 } }), 1, "unreadable history keeps this job's own count");
});

test("a challenge on the first record page records which check tripped, the bare page, title, status, frames and replica, and escalates the cooldown", async () => {
  const cfFrame = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abcDEF0123456789xyzQ/0x4AAAAAAAabcdefghijkl/auto/normal?token=tok-secret";
  const run = recordFlowPage({
    title: (url) => (/CapDetail/.test(url) ? "Just a moment..." : "My Records"),
    status: 403,
    env: { RAILWAY_REPLICA_ID: "replica-7" },
    challengeStrikes: 1,
  });
  const transport = await run.transport;
  const err = await transport.focusRecord(CF_RECORD).catch((e) => e);
  assert.equal(err.code, "rate_limited");
  assert.equal(err.retryAfterSeconds, 14400, "the second challenge in a row waits 4 h");
  assert.equal(err.challenge.check, "title");
  assert.equal(err.challenge.matched, "just a moment");
  assert.equal(err.challenge.url, "https://aca-prod.accela.com/ARLINGTONCO/Cap/CapDetail.aspx", "no query string");
  assert.equal(err.challenge.title, "Just a moment...");
  assert.equal(err.challenge.http_status, 403);
  assert.equal(err.challenge.replica, "replica-7");
  assert.equal(err.challenge.strike, 2);
  assert.equal(err.challenge.cooldown_seconds, 14400);
  assert.match(err.message, /^Cloudflare rate limited the portal session \(title check on https:\/\/aca-prod\.accela\.com\/ARLINGTONCO\/Cap\/CapDetail\.aspx; next try in 4 h\)$/);
  assert.ok(run.state.logs.some((e) => e.code === "portal_challenge" && e.check === "title"));
  const again = await transport.focusRecord(CF_RECORD_2).catch((e) => e);
  assert.equal(again, err, "the held session sends nothing more");

  const framed = recordFlowPage({ frames: (url) => (/CapDetail/.test(url) ? [cfFrame] : []) });
  const frameErr = await (await framed.transport).focusRecord(CF_RECORD).catch((e) => e);
  assert.equal(frameErr.challenge.check, "frame");
  assert.equal(frameErr.retryAfterSeconds, 7200, "a first challenge waits 2 h");
  assert.equal(frameErr.challenge.frames.length, 1);
  assert.match(frameErr.challenge.frames[0], /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//);
  assert.equal(frameErr.challenge.replica, null);

  const text = JSON.stringify([err.message, err.challenge, frameErr.challenge, run.state.logs, framed.state.logs]);
  assert.equal(/tok-secret|token=|pw-secret|acct-user|abcDEF0123456789xyzQ|0x4AAAAAAAabcdefghijkl|capID1/.test(text), false, "no query, token, challenge id or credential is recorded");

  const titled = await recordFlowPage({ title: (url) => (/Dashboard/.test(url) ? "Attention Required! | Cloudflare" : "x") }).transport.then(() => null, (e) => e);
  assert.equal(titled.code, "rate_limited", "a challenge right after login still stops the run");
  assert.equal(titled.challenge.check, "title");
  assert.equal(titled.challenge.matched, "attention required");
  assert.equal(titled.challenge.url, "https://aca-prod.accela.com/ARLINGTONCO/Dashboard.aspx");
});

test("the first record opens from its My Records link after a 2-4 s pause; later records use the direct URL; the URL is the fallback", async () => {
  const { capUrl } = require("../permit-sync/adapters/arlington-accela/live-transport");
  const run = recordFlowPage({ random: () => 0.5 });
  const transport = await run.transport;
  await transport.focusRecord(CF_RECORD);
  assert.deepEqual(run.state.clicks, ["B2201029"], "the record number link on the list was clicked");
  assert.equal(run.state.gotos.some((u) => /CapDetail/.test(u)), false, "the record URL was not opened directly");
  assert.ok(/MyRecordsCap\.aspx/.test(run.state.gotos[run.state.gotos.length - 1]), "My Records was listed first");
  assert.deepEqual(run.state.waits.filter((ms) => ms >= 2000), [3000], "one reading pause before the click");

  await transport.focusRecord(CF_RECORD_2);
  assert.equal(run.state.gotos[run.state.gotos.length - 1], capUrl(CF_RECORD_2.portal_record_id), "a later record keeps the direct URL");
  assert.deepEqual(run.state.clicks, ["B2201029"]);

  const jitter = [0, 0.9999999].map(async (r) => {
    const one = recordFlowPage({ random: () => r });
    await (await one.transport).focusRecord(CF_RECORD);
    return one.state.waits.filter((ms) => ms >= 1000);
  });
  assert.deepEqual(await Promise.all(jitter), [[2000], [4000]], "the pause stays within 2-4 s");

  const noLink = recordFlowPage({ linkFound: false });
  await (await noLink.transport).focusRecord(CF_RECORD);
  assert.equal(noLink.state.clicks.length, 0);
  assert.equal(noLink.state.gotos[noLink.state.gotos.length - 1], capUrl(CF_RECORD.portal_record_id), "the direct URL is the fallback");
  assert.equal(noLink.state.waits.some((ms) => ms >= 2000), false, "no pause without a link to click");
  assert.ok(noLink.state.logs.some((e) => e.code === "record_list_fallback"));
});

test("openArlington hands the challenge streak of this credential's recent jobs to the transport", async () => {
  process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY = process.env.PORTAL_CREDENTIALS_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString("base64");
  const enc = require("../app/services/portal-credentials/portal-credentials-crypto").encryptPortalPassword("secret");
  const jobs = [{ id: "j-old", status: "failed", error_code: "rate_limited", checkpoint: { portal_challenge_strikes: 2, portal_cooldown_until: new Date(Date.now() - 1000).toISOString() } }];
  const supabase = {
    from(table) {
      const chain = {
        select() { return chain; }, eq() { return chain; }, is() { return chain; }, in() { return chain; }, order() { return chain; }, limit() { return chain; }, range() { return chain; },
        then(resolve) { resolve({ data: table === "permit_sync_jobs" ? jobs : [], error: null }); },
        async single() {
          if (table === "portal_credentials") return { data: { portal_username: "acct", portal_password: enc, login_url: "https://aca-prod.accela.com/ARLINGTONCO/Login.aspx" }, error: null };
          return { data: { settings: {} }, error: null };
        },
      };
      return chain;
    },
  };
  let seen = null;
  const open = worker.buildOpenAdapter({
    supabase,
    env: { PERMIT_SYNC_MODE: "deep" },
    launchContext: async () => { throw new Error("browser should be created by the transport"); },
    createArlingtonTransport: async (args) => { seen = args; return { close: async () => {}, async listRecords() { return { rows: [], total: 0, pageSize: 10 }; }, async readPermit() { return {}; } }; },
    lock: async () => {},
  });
  const session = await open({ id: "j-new", adapter_key: "arlington-accela", credential_id: "c1", checkpoint: {}, trigger: "manual", options: { only_portal_record_ids: ["x"] } });
  assert.equal(seen.challengeStrikes, 2);
  await session.close();
});

test("Arlington proxy and realistic context: default Arlington enables realistic context + stealth; opt-out and OS UA match platform", async () => {
  const { arlingtonUserAgent } = require("../permit-sync/adapters/arlington-accela/context");
  assert.match(arlingtonUserAgent("136.0.7103.25", { platform: "linux" }), /X11; Linux x86_64.*Chrome\/136\.0\.0\.0/);
  assert.match(arlingtonUserAgent("136.0.7103.25", { platform: "darwin" }), /Macintosh; Intel Mac OS X 10_15_7.*Chrome\/136\.0\.0\.0/);
  assert.match(arlingtonUserAgent("136.0.7103.25", { platform: "win32" }), /Windows NT 10\.0; Win64; x64.*Chrome\/136\.0\.0\.0/);
  assert.equal(
    arlingtonUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/136.0.0.0 Safari/537.36"),
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
  );

  const seen = [];
  const logs = [];
  let stealthScripts = 0;
  const fakeBrowser = () => ({
    version: () => "136.0.7103.25",
    newContext: async (opts) => {
      seen.push(opts);
      return { addInitScript: async () => { stealthScripts += 1; }, close: async () => {} };
    },
    close: async () => {},
  });
  const launched = await worker.launchChromiumContext({
    acceptDownloads: true,
    adapterKey: "arlington-accela",
    env: {},
    log: (e) => logs.push(e),
    launchBrowser: async () => fakeBrowser(),
  });
  await launched.close();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].acceptDownloads, true);
  assert.equal(seen[0].locale, "en-US");
  assert.equal(seen[0].timezoneId, "America/New_York");
  assert.deepEqual(seen[0].viewport, { width: 1366, height: 768 });
  assert.match(seen[0].userAgent, /Chrome\/136\.0\.0\.0/);
  assert.equal(/HeadlessChrome/i.test(seen[0].userAgent), false);
  assert.equal(stealthScripts, 1, "stealth init script hides navigator.webdriver for Arlington");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].code, "arlington_context");
  assert.equal(logs[0].step, "direct");

  const optOutSeen = [];
  const optOutLogs = [];
  const optOut = await worker.launchChromiumContext({
    acceptDownloads: true,
    adapterKey: "arlington-accela",
    env: { PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT: "0" },
    log: (e) => optOutLogs.push(e),
    launchBrowser: async () => ({
      version: () => "136.0.7103.25",
      newContext: async (opts) => { optOutSeen.push(opts); return { addInitScript: async () => {}, close: async () => {} }; },
      close: async () => {},
    }),
  });
  await optOut.close();
  assert.deepEqual(optOutSeen, [{ acceptDownloads: true }], "opt-out disables realistic context");
  assert.equal(optOutLogs.length, 0);
});

test("Arlington proxy env var passes parsed server, username and password and redacts credentials in logs and errors", async () => {
  const seen = [];
  const logs = [];
  const fakeBrowser = () => ({
    version: () => "136.0.7103.25",
    newContext: async (opts) => { seen.push(opts); return { close: async () => {} }; },
    close: async () => {},
  });
  const launched = await worker.launchChromiumContext({
    acceptDownloads: true,
    adapterKey: "arlington-accela",
    env: { PERMIT_SYNC_ARLINGTON_PROXY_URL: "http://proxyuser:super-secret-pass@us-res.example.com:8080" },
    log: (e) => logs.push(e),
    launchBrowser: async () => fakeBrowser(),
  });
  await launched.close();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].proxy, {
    server: "http://us-res.example.com:8080",
    username: "proxyuser",
    password: "super-secret-pass",
  });
  assert.equal(seen[0].locale, "en-US");
  assert.equal(seen[0].timezoneId, "America/New_York");
  assert.deepEqual(seen[0].viewport, { width: 1366, height: 768 });
  assert.match(seen[0].userAgent, /Chrome\/136\.0\.0\.0/);
  assert.equal(/HeadlessChrome/i.test(seen[0].userAgent), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].code, "arlington_context");
  assert.equal(logs[0].step, "proxy=us-res.example.com:8080");
  const serialized = JSON.stringify(logs);
  assert.equal(/super-secret-pass|proxyuser/.test(serialized), false, "credentials never appear in logs");

  const socks = [];
  const launchedSocks = await worker.launchChromiumContext({
    acceptDownloads: false,
    adapterKey: "arlington-accela",
    env: { PERMIT_SYNC_ARLINGTON_PROXY_URL: "socks5://u1:p2@isp.example.net:1080" },
    launchBrowser: async () => ({
      version: () => "134.0.1.2",
      newContext: async (opts) => { socks.push(opts); return { close: async () => {} }; },
      close: async () => {},
    }),
  });
  await launchedSocks.close();
  assert.deepEqual(socks[0].proxy, { server: "socks5://isp.example.net:1080", username: "u1", password: "p2" });

  let closedOnErr = false;
  const badErr = await worker.launchChromiumContext({
    adapterKey: "arlington-accela",
    env: { PERMIT_SYNC_ARLINGTON_PROXY_URL: "ftp://baduser:badpass@host:21" },
    launchBrowser: async () => ({
      version: () => "136.0.0.0",
      newContext: async () => ({ close: async () => {} }),
      close: async () => { closedOnErr = true; },
    }),
  }).catch((e) => e);
  assert.ok(badErr instanceof Error);
  assert.equal(closedOnErr, true, "browser is closed if proxy parsing fails");
  assert.equal(/baduser|badpass/.test(badErr.message), false, "invalid proxy error never leaks credentials");
});

test("Arlington realistic context flag sets locale, timezone and non-headless UA only for Arlington; non-Arlington adapters stay unchanged", async () => {
  const env = {
    PERMIT_SYNC_ARLINGTON_PROXY_URL: "http://user:pass@us-res.example.com:8080",
    PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT: "1",
  };
  const fakeBrowser = (sink) => ({
    version: () => "135.0.7000.1",
    newContext: async (opts) => { sink.push(opts); return { close: async () => {} }; },
    close: async () => {},
  });

  const arlRealisticOnly = [];
  const arlLogs = [];
  const l1 = await worker.launchChromiumContext({
    acceptDownloads: true,
    adapterKey: "arlington-accela",
    env: { PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT: "1" },
    log: (e) => arlLogs.push(e),
    launchBrowser: async () => fakeBrowser(arlRealisticOnly),
  });
  await l1.close();
  assert.equal(arlRealisticOnly[0].proxy, undefined);
  assert.equal(arlRealisticOnly[0].locale, "en-US");
  assert.equal(arlRealisticOnly[0].timezoneId, "America/New_York");
  assert.deepEqual(arlRealisticOnly[0].viewport, { width: 1366, height: 768 });
  assert.match(arlRealisticOnly[0].userAgent, /Chrome\/135\.0\.0\.0/);
  assert.equal(/HeadlessChrome/i.test(arlRealisticOnly[0].userAgent), false);
  assert.equal(arlLogs[0].step, "direct");

  for (const other of [null, "dc-projectdox", "montgomery-projectdox", "pgc-eplan"]) {
    const otherSeen = [];
    const otherLogs = [];
    let otherStealth = 0;
    const l = await worker.launchChromiumContext({
      acceptDownloads: true,
      adapterKey: other,
      env,
      log: (e) => otherLogs.push(e),
      launchBrowser: async () => ({
        version: () => "135.0.7000.1",
        newContext: async (opts) => { otherSeen.push(opts); return { addInitScript: async () => { otherStealth += 1; }, close: async () => {} }; },
        close: async () => {},
      }),
    });
    await l.close();
    assert.deepEqual(otherSeen, [{ acceptDownloads: true }], `${other || "default"} gets no proxy and no context change`);
    assert.equal(otherLogs.length, 0);
    assert.equal(otherStealth, 0, `${other || "default"} gets no Arlington stealth script`);
  }
});

test("Arlington managed JS challenge waits up to 20s and continues if solved; hard 403 block aborts immediately", async () => {
  let titleCalls = 0;
  const solving = recordFlowPage({
    title: (url) => {
      if (!/CapDetail/.test(url)) return "My Records";
      titleCalls += 1;
      return titleCalls <= 2 ? "Just a moment..." : "Accela Citizen Access";
    },
    status: 403,
  });
  const transport = await solving.transport;
  await transport.focusRecord(CF_RECORD);
  assert.ok(solving.state.logs.some((e) => e.code === "portal_challenge_wait"));
  assert.ok(solving.state.logs.some((e) => e.code === "portal_challenge_resolved"));
  assert.equal(solving.state.logs.some((e) => e.code === "portal_challenge"), false);

  const hardBlock = recordFlowPage({
    title: (url) => (/Dashboard/.test(url) ? "Attention Required! | Cloudflare" : "x"),
    status: 403,
  });
  const err = await hardBlock.transport.then(() => null, (e) => e);
  assert.equal(err.code, "rate_limited");
  assert.equal(err.challenge.matched, "attention required");
  assert.equal(hardBlock.state.waits.filter((ms) => ms === 2000).length, 0, "hard block aborts immediately without polling");
});

test("Arlington blank Related Records, inspections > Completed (N), and permanent ePlan walls", async () => {
  assert.equal(parse.relatedRecordsConfirmedEmpty("<table><tr><th>Record Number</th><th>Record Type</th><th>Date</th></tr></table>"), true);
  assert.equal(parse.relatedRecordsConfirmedEmpty("<div>Related Records</div><div></div>"), true);
  assert.equal(parse.relatedRecordsConfirmedEmpty("<table><tr><td>B2201029</td><td>Building</td></tr></table>"), false);
  assert.equal(parse.inspectionsComplete([1, 2, 3, 4, 5, 6], 5), true);
  assert.equal(parse.inspectionsComplete([1, 2, 3, 4], 3), true);
  assert.equal(parse.inspectionsComplete([1, 2], 5), false);

  const adapter = createArlingtonAdapter({
    transport: {
      async readPermit() {
        return {
          module: "Building",
          header: { permitNumber: "B2201016", statusRaw: "Issued", title: "Building" },
          info: [{ label: "Work Location", value: "1000 N GLEBE RD" }],
          related: { read: true, rows: [], confirmedEmpty: parse.relatedRecordsConfirmedEmpty("<table><tr><th>Record Number</th><th>Record Type</th><th>Date</th></tr></table>") },
          projectInfo: { read: false, fields: [], error: "project information was not opened" },
          workflow: { recognized: true, expanded: true, stages: [{ name: "Application Submittal", complete: true, children: [] }] },
          inspections: { read: true, expected: 5, complete: true, rows: Array.from({ length: 6 }, (_, i) => ({ inspectionId: String(10000 + i), name: `Insp ${i}`, status: "Approved", dateRaw: "01/01/2026" })) },
          reviewHistory: { read: false, rows: [], error: "plan review unavailable" },
          reviews: { present: true, rows: [], complete: false, error: "plan review unavailable" },
          files: { read: true, complete: false, documents: [], folders: [], error: "eplan documents were not available" },
          portal: { planReview: { state: "unavailable", documents: 0 } },
        };
      },
    },
  });
  const out = await adapter.fetchPermit({ portal_record_id: "22CAP-00000-00016|Building", permit_number: "B2201016" });
  assert.equal(out.sections.info.status, "ok", "blank Related Records table + unavailable ePlan projectInfo does not mark info partial");
  assert.equal(out.sections.tasks.status, "ok", "6 inspection rows vs Completed (5) is ok");
  assert.equal(out.sections.reviews.status, "partial");
  assert.equal(out.sections.reviews.error, "plan review unavailable");
  assert.equal(out.sections.workflows.status, "partial");
  assert.equal(out.sections.workflows.error, "plan review unavailable");
  assert.equal(out.sections.files.status, "partial");
  assert.equal(out.sections.files.error, "eplan documents were not available");
});

test("Arlington Bug 1: eplanPageState ignores incidental 504 numbers/scripts and matches real 504 gateway timeouts", () => {
  assert.equal(parse.eplanPageState("<div>504 Gateway Time-out</div>"), "gateway");
  assert.equal(parse.eplanPageState("<h1>Gateway Timeout</h1>"), "gateway");
  assert.equal(parse.eplanPageState("<div>HTTP 504</div>"), "gateway");
  assert.equal(parse.eplanPageState("<div>Error 504</div>"), "gateway");
  assert.equal(parse.eplanPageState("<div>504</div>"), "gateway");
  // Incidental 504 in document IDs, file sizes, phone numbers, addresses, or script tags must NOT trigger gateway timeout.
  assert.equal(parse.eplanPageState("<div>File size: 504 KB — Plan Set Documents</div>"), null);
  assert.equal(parse.eplanPageState("<div>Phone: (703) 504-1234 | Address: 504 N Glebe Rd</div>"), null);
  assert.equal(parse.eplanPageState("<div><script>var docId = 1504882;</script><div>Plan Set Documents</div></div>"), null);
  assert.equal(parse.eplanPageState("<div>CADD25-05041 Review Results</div>"), null);
});

test("Arlington Bug 2: multi-page Accela attachment ids keep page 1 compatible and keep pages 2-5 distinct", () => {
  const { formatAccelaPortalFileId, parseAccelaPortalFileId, attachmentRowsSignature } = require("../permit-sync/adapters/arlington-accela/live-transport");
  const target = "attachmentList$gdvAttachmentList$ctl02$lnkFileName";

  const p1 = formatAccelaPortalFileId(target, 1);
  assert.equal(p1, `accela:${encodeURIComponent(target)}`);
  assert.deepEqual(parseAccelaPortalFileId(p1), { page: 1, eventTarget: target });

  const p2 = formatAccelaPortalFileId(target, 2);
  const p5 = formatAccelaPortalFileId(target, 5);
  assert.equal(p2, `accela:p2:${encodeURIComponent(target)}`);
  assert.equal(p5, `accela:p5:${encodeURIComponent(target)}`);
  assert.notEqual(p1, p2);
  assert.notEqual(p2, p5);
  assert.deepEqual(parseAccelaPortalFileId(p2), { page: 2, eventTarget: target });
  assert.deepEqual(parseAccelaPortalFileId(p5), { page: 5, eventTarget: target });
  assert.equal(parseAccelaPortalFileId("eplan:12345"), null);

  // 5 pages x 5 rows reusing ctl02..ctl06 normalize into 25 distinct documents.
  const docs = [];
  for (let page = 1; page <= 5; page += 1) {
    for (let row = 2; row <= 6; row += 1) {
      const ev = `attachmentList$gdvAttachmentList$ctl0${row}$lnkFileName`;
      docs.push({
        portalFileId: formatAccelaPortalFileId(ev, page),
        folderKey: "accela:attachments",
        folderName: "Attachments",
        name: `Doc_p${page}_r${row}.pdf`,
        rawDate: "08/18/2025",
        dateKind: "accela",
        sizeText: "100 KB",
        downloadable: true,
        kind: "Attachment",
      });
    }
  }
  const built = norm.fileItems({
    folders: [{ key: "accela:attachments", name: "Attachments", parent: "accela", filesCount: docs.length, downloadable: true }],
    documents: docs,
  });
  assert.equal(built.documents.length, 25);
  assert.equal(new Set(built.documents.map((d) => d.key)).size, 25);

  const sig1 = attachmentRowsSignature([{ eventTarget: target, name: "A.pdf", rawDate: "01/01/2026", sizeText: "10 KB" }]);
  const sig2 = attachmentRowsSignature([{ eventTarget: target, name: "B.pdf", rawDate: "01/01/2026", sizeText: "10 KB" }]);
  assert.notEqual(sig1, sig2);
});

test("Arlington Bug 3: Related Records 'No records found.' is confirmed empty and keeps info ok", async () => {
  assert.equal(parse.relatedRecordsConfirmedEmpty("<div>No records found.</div>"), true);
  assert.equal(parse.relatedRecordsConfirmedEmpty("<td><span>No records found.</span></td>"), true);
  assert.equal(parse.relatedRecordsConfirmedEmpty("<div>CADD25-03835 No records found.</div>"), false);

  const adapter = createArlingtonAdapter({
    transport: {
      async readPermit() {
        return {
          module: "Building",
          header: { permitNumber: "CADD25-03835", statusRaw: "Issued", title: "Commercial Addition" },
          info: [{ label: "Work Location", value: "4834 LANGSTON BLVD" }],
          related: { read: true, rows: [], confirmedEmpty: parse.relatedRecordsConfirmedEmpty("<div>No records found.</div>") },
          projectInfo: { read: true, fields: [{ label: "Project ID", value: "25-001" }] },
          workflow: { recognized: true, expanded: true, stages: [{ name: "Application Submittal", complete: true, children: [] }] },
          inspections: { read: true, expected: 0, complete: true, rows: [] },
          reviewHistory: { read: true, rows: [] },
          reviews: { present: false, rows: [] },
          files: { read: true, complete: true, documents: [], folders: [], expectedDocuments: 0 },
          portal: { planReview: { state: "open", documents: 0 } },
        };
      },
    },
  });
  const out = await adapter.fetchPermit({ portal_record_id: "25REC-00000-00H4S|Building", permit_number: "CADD25-03835" });
  assert.equal(out.sections.info.status, "ok");
  assert.equal(out.sections.status.raw.navigation.sections.related_records.state, "empty");
});
