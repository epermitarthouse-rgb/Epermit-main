"use strict";

/**
 * Signed-in Arlington session for the shared worker.
 * ePlan is opened from the Accela Plan Review tab. A cold ePlan URL is not used.
 * File bytes use download.js (Invoke, Poll, DocumentStream), one file at a time.
 * The verification token is never put in an error message.
 */

const {
  parseMyRecords, parseRecordHeader, parseInfoFields, parseProjectInformation, parseProcessingStatus, parseReviewComments,
  parseEplanDocuments, parseReviewHistory, fillCycleDates, COMMENT_ID, parseAccelaAttachments, parseRelatedRecords, relatedRecordsConfirmedEmpty, projectInfoFromRelatedDump, parseInspections, inspectionExpected, inspectionsComplete, eplanPageState,
} = require("./parse");
const { parsePortalRecordId } = require("./normalize");
const { decideRequest } = require("./guard");
const { downloadEplanDocument, postPrepare, retryEplanDownload, sectionUnavailableError, SECTION_UNAVAILABLE_STATES, PREPARE_TIMEOUT_MS } = require("./download");
const { streamHttpToFile } = require("./stream");
const { classifyPortalBody, isLoginPage, attachmentPostUrl, attachmentListState, attachmentFrameAccepted, browserActionable } = require("./content");
const fs = require("node:fs");
const { AuthError, PortalChangedError, RateLimitedError, SafetyViolationError, SessionEndedError, TransientError } = require("../../core/errors");
const { challengeMatch, createAdaptivePace, limitFromStatus } = require("./pace");
const { recordsNavigation, challengeCooldownSeconds } = require("./resume");

const CHALLENGE_URL = /cdn-cgi\/challenge|\/cdn-cgi\/l\/chk/i;
const CHALLENGE_FRAME = /challenges\.cloudflare\.com|cdn-cgi\/challenge|\/cdn-cgi\/l\/chk/i;

/** Address without query or fragment. `opaque` cuts long id-like path segments (challenge frames carry them). */
function bareUrl(raw, { opaque = false } = {}) {
  try {
    const u = new URL(String(raw || ""));
    const pathname = opaque ? u.pathname.split("/").map((s) => (s.length >= 16 && /\d/.test(s) ? "~" : s)).join("/") : u.pathname;
    return `${u.origin}${pathname}`.slice(0, 200);
  } catch (_) {
    return "unknown";
  }
}

function liftCommentRows(value, depth = 4) {
  if (depth < 0 || value == null) return [];
  if (Array.isArray(value)) return value.filter((row) => row && typeof row === "object");
  if (typeof value !== "object") return [];
  for (const key of ["comments", "Comments", "data", "Data", "Items", "items", "Results", "results", "Records", "records", "Rows", "rows", "value", "Value", "payload", "Payload"]) {
    if (value[key] == null) continue;
    const found = liftCommentRows(value[key], depth - 1);
    if (found.length) return found;
  }
  return [];
}

/** Supporting Documents list a Delete control and no Download control on the portal. */
const SUPPORTING_NO_DOWNLOAD = "Supporting Documents (portal_no_download_control: Delete only, no Download)";

const BASE = "https://aca-prod.accela.com/ARLINGTONCO";
const RECORDS = `${BASE}/Cap/MyRecordsCap.aspx?TabName=Home&TabList=Home`;

function arlingtonLoginUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:") return null;
    if (u.hostname.toLowerCase() !== "aca-prod.accela.com") return null;
    if (!/\/ARLINGTONCO(\/|$)/i.test(u.pathname)) return null;
    return u.toString();
  } catch (_) {
    return null;
  }
}

function capUrl(id) {
  const parsed = parsePortalRecordId(id);
  if (!parsed) throw new PortalChangedError("permit id is not a cap id plus module");
  const q = new URLSearchParams({
    Module: parsed.module,
    TabName: parsed.module,
    capID1: parsed.cap1,
    capID2: parsed.cap2,
    capID3: parsed.cap3,
    agencyCode: "ARLINGTONCO",
    IsToShowInspection: "",
  });
  return `${BASE}/Cap/CapDetail.aspx?${q.toString()}`;
}

function readMs(env, name, fallback) {
  const n = Number.parseInt(String((env && env[name]) || ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const MAX_ATTACHMENT_PAGES = 30;

/**
 * ASP.NET GridView reuses ctl02..ctl06 on every page of gdvAttachmentList.
 * Page 1 keeps the original `accela:<encodedTarget>` key for compatibility with existing stored rows;
 * pages 2+ carry `accela:p<page>:<encodedTarget>` so multi-page files never collide or download page 1's row.
 */
function formatAccelaPortalFileId(eventTarget, pageNo = 1) {
  const page = Number.isInteger(pageNo) && pageNo > 1 ? pageNo : 1;
  const encoded = encodeURIComponent(String(eventTarget || ""));
  return page > 1 ? `accela:p${page}:${encoded}` : `accela:${encoded}`;
}

function parseAccelaPortalFileId(portalFileId) {
  const raw = String(portalFileId || "");
  if (!raw.startsWith("accela:")) return null;
  const rest = raw.slice("accela:".length);
  const paged = /^p(\d+):(.*)$/.exec(rest);
  if (paged) {
    return { page: Math.max(1, Number(paged[1]) || 1), eventTarget: decodeURIComponent(paged[2]) };
  }
  return { page: 1, eventTarget: decodeURIComponent(rest) };
}

function attachmentRowsSignature(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((r) => `${r.eventTarget || ""}|${r.name || ""}|${r.rawDate || ""}|${r.sizeText || ""}`)
    .join("\n");
}

/**
 * Finds the Processing Status stage links in the live page. Runs inside the browser.
 * mode "list": one entry per visible Expand or Collapse link of a stage: { name, label, open }.
 * mode "link": the Expand link of the stage called `name`, or null.
 * A stage is found by its name every time because the portal may reload the table after a click,
 * and an open stage's link reads "Collapse", so neither a held element nor the link name "Expand" is a safe handle.
 */
function probeProcessingStages({ mode, name }) {
  const flat = (text) => (text || "").replace(/\s+/g, " ").trim();
  const stageNames = (text) => {
    const found = [];
    if (/Application Submittal/.test(text)) found.push("Application Submittal");
    if (/Completeness Check/.test(text)) found.push("Completeness Check");
    if (/Plan Review/.test(text.replace(/Final Review/g, " "))) found.push("Plan Review");
    if (/Final Review/.test(text)) found.push("Final Review");
    if (/Issuance/.test(text)) found.push("Issuance");
    if (/\bInspection\b/.test(text.replace(/Inspections/g, " "))) found.push("Inspection");
    return found;
  };
  const stageNamePattern = /Application Submittal|Completeness Check|Plan Review|Final Review|Issuance|Inspection/;
  const reject = /More Details|Record Info|Payments|Create Amendment|Request Extension|Schedule or Request/;
  const out = [];
  for (const el of document.querySelectorAll("a")) {
    const label = flat(el.textContent) || flat(el.getAttribute("aria-label")) || flat(el.getAttribute("title"));
    if (label !== "Expand" && label !== "Collapse") continue;
    if (el.offsetParent === null) continue;
    let inWorkflow = false;
    let node = el;
    for (let depth = 0; node && depth < 8 && !inWorkflow; depth += 1, node = node.parentElement) {
      const nearby = [...(node.parentElement ? node.parentElement.children : [])]
        .map((child) => flat(child.innerText))
        .filter((text) => text && text.length < 80)
        .join(" | ");
      if (stageNamePattern.test(nearby) && !reject.test(nearby)) inWorkflow = true;
    }
    if (!inWorkflow) continue;
    let block = null;
    let stage = null;
    node = el;
    for (let depth = 0; node && depth < 10; depth += 1, node = node.parentElement) {
      const names = stageNames(flat(node.innerText));
      if (names.length === 1) { block = node; stage = names[0]; }
      if (names.length > 1) break;
    }
    if (!block || !stage) continue;
    if (mode === "link") {
      if (stage === name && label === "Expand") return el;
      continue;
    }
    out.push({ name: stage, label, open: label === "Collapse" || /Due on|Marked as/.test(flat(block.innerText)) });
  }
  return mode === "link" ? null : out;
}

/**
 * Opens each Processing Status stage once. Returns true only when every stage that offers an Expand link opened.
 * After a click the stage is looked up again by its name in the current table, because the portal reloads the
 * table and a handle to the clicked link is then detached and would never read "Collapse".
 * A stage that does not open is skipped so the rest still open, and the result is false so the section stays partial.
 */
async function expandProcessingStages(page, { paced = (action) => action() } = {}) {
  const attempted = new Set();
  let skipped = false;
  const stageState = async (name) => {
    const list = await page.evaluate(probeProcessingStages, { mode: "list" }).catch(() => []);
    const mine = (list || []).filter((entry) => entry.name === name);
    return { found: mine.length > 0, open: mine.some((entry) => entry.open) };
  };
  const clickStage = async (name, { patient }) => {
    const handle = await page.evaluateHandle(probeProcessingStages, { mode: "link", name }).catch(() => null);
    const link = handle && handle.asElement ? handle.asElement() : null;
    if (!link) {
      if (handle) await handle.dispose().catch(() => {});
      return false;
    }
    if (patient) {
      await paced(() => link.click({ timeout: 5000 })).catch(async () => {
        await link.evaluate((el) => el.click()).catch(() => null);
      });
    } else {
      await link.evaluate((el) => el.click()).catch(() => null);
    }
    await link.dispose().catch(() => {});
    return true;
  };
  for (let i = 0; i < 80; i += 1) {
    const list = await page.evaluate(probeProcessingStages, { mode: "list" }).catch(() => []);
    const next = (list || []).find((entry) => entry.label === "Expand" && !entry.open && !attempted.has(entry.name));
    if (!next) return !skipped;
    attempted.add(next.name);
    if (!(await clickStage(next.name, { patient: true }))) {
      skipped = true;
      continue;
    }
    let opened = false;
    for (let wait = 0; wait < 12 && !opened; wait += 1) {
      await page.waitForTimeout(400);
      let state = await stageState(next.name);
      // A stage missing here means the table is still reloading; it is not treated as open.
      if (!state.open && wait === 2 && state.found) {
        await clickStage(next.name, { patient: false });
        state = await stageState(next.name);
      }
      opened = state.open;
    }
    if (!opened) skipped = true;
  }
  return false;
}

/**
 * `challengeStrikes`: Cloudflare challenges in a row before this session (resume.js loadChallengeStreak); a challenge
 * in this session sets the next cooldown from it. `random` jitters the pause before a record link is clicked.
 */
async function createArlingtonLiveTransport({ launchContext, username, password, loginUrl = null, log = () => {}, env = process.env, challengeStrikes = 0, random = Math.random }) {
  if (!launchContext) throw new Error("launchContext is required");
  const launched = await launchContext();
  const page = await launched.context.newPage();
  const pace = createAdaptivePace({
    minIntervalMs: readMs(env, "PERMIT_SYNC_ARLINGTON_MIN_INTERVAL_MS", 1500),
    maxIntervalMs: readMs(env, "PERMIT_SYNC_ARLINGTON_MAX_INTERVAL_MS", 20000),
  });
  log({ code: "pace", min_interval_ms: pace.interval() });
  const prepareTimeoutMs = readMs(env, "PERMIT_SYNC_ARLINGTON_EPLAN_PREPARE_TIMEOUT_MS", PREPARE_TIMEOUT_MS);
  let lastNavigationStatus = null;
  page.on("response", (res) => {
    try {
      const req = res.request();
      if (req.resourceType() === "document" && (typeof page.mainFrame !== "function" || req.frame() === page.mainFrame())) {
        lastNavigationStatus = res.status();
      }
      const hit = limitFromStatus({
        status: res.status(),
        resourceType: res.request().resourceType(),
        retryAfter: res.headers()["retry-after"],
        url: res.url(),
      });
      if (hit) pace.hold(hit);
      else if (res.status() === 503 && res.request().resourceType() === "document") pace.slowDown();
    } catch (_) { /* a late response must not start another request */ }
  });
  await page.route("**/*", (route) => {
    const req = route.request();
    const verdict = decideRequest({ method: req.method(), url: req.url(), body: req.postData() || "" });
    if (!verdict.allowed) {
      let host = "bad";
      try { host = new URL(req.url()).host; } catch (_) { /* leave host unlabeled */ }
      log({ code: "blocked", rule: verdict.rule, host });
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });

  let downloading = false;
  let focused = null;

  /**
   * Stops the session on a Cloudflare challenge. The error's `challenge` says which check tripped (url, title, body
   * or frame), the page address without its query, the title, the last navigation status, any challenge frames,
   * the replica, and this challenge's place in the streak with its cooldown. No cookie, token or credential is read.
   */
  async function holdLimit(check, { matched = null, source = null } = {}) {
    if (pace.held()) return pace.held();
    const strike = (Number(challengeStrikes) || 0) + 1;
    const cooldown = challengeCooldownSeconds(strike);
    const title = String(await page.title().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 120);
    let frames = [];
    try {
      frames = page.frames().map((f) => f.url()).filter((u) => CHALLENGE_FRAME.test(u)).map((u) => bareUrl(u, { opaque: true })).slice(0, 5);
    } catch (_) { frames = []; }
    const challenge = {
      check,
      url: bareUrl(page.url()),
      title,
      http_status: lastNavigationStatus,
      frames,
      replica: String(env.RAILWAY_REPLICA_ID || "").slice(0, 120) || null,
      strike,
      cooldown_seconds: cooldown,
      ...(matched ? { matched } : {}),
      ...(source ? { source } : {}),
    };
    if (pace.held()) return pace.held();
    const err = new RateLimitedError(`Cloudflare rate limited the portal session (${check} check on ${challenge.url}; next try in ${cooldown / 3600} h)`, cooldown);
    err.challenge = challenge;
    pace.hold(err);
    log({ code: "portal_challenge", ...challenge });
    return err;
  }

  const challengeWaitMs = readMs(env, "PERMIT_SYNC_ARLINGTON_CHALLENGE_WAIT_MS", 20000);
  const challengePollMs = readMs(env, "PERMIT_SYNC_ARLINGTON_CHALLENGE_POLL_MS", 2000);

  async function inspectChallenge({ includeFrames = true } = {}) {
    const title = await page.title().catch(() => "");
    const matched = challengeMatch(title);
    // Hard block pages ("Attention Required! | Cloudflare", "Sorry, you have been blocked", etc.) never auto-solve.
    if (matched && matched !== "just a moment") {
      return { check: "title", matched, soft: false };
    }
    if (CHALLENGE_URL.test(page.url())) {
      return { check: "url", matched: matched || null, soft: true };
    }
    if (includeFrames) {
      for (const frame of page.frames()) {
        let furl = "";
        try { furl = frame.url(); } catch (_) { furl = ""; }
        if (CHALLENGE_URL.test(furl)) {
          return { check: "frame", matched: matched || null, soft: true };
        }
      }
    }
    if (matched === "just a moment") {
      return { check: "title", matched, soft: true };
    }
    return null;
  }

  /**
   * Waits up to ~20 s (polling every 2 s, without reloading) for a Cloudflare JS/managed challenge
   * ("Just a moment...") to auto-solve and set cf_clearance. Hard block pages abort immediately.
   */
  async function resolveChallenge({ includeFrames = true } = {}) {
    let hit = await inspectChallenge({ includeFrames });
    if (!hit) return null;
    if (!hit.soft || challengeWaitMs <= 0) {
      return holdLimit(hit.check, { matched: hit.matched });
    }
    const pollMs = Math.max(100, Math.min(challengePollMs, challengeWaitMs));
    const maxPolls = Math.max(1, Math.ceil(challengeWaitMs / pollMs));
    log({ code: "portal_challenge_wait", check: hit.check, matched: hit.matched, max_wait_ms: challengeWaitMs });
    for (let poll = 1; poll <= maxPolls; poll += 1) {
      if (pace.held()) return pace.held();
      await page.waitForTimeout(pollMs);
      hit = await inspectChallenge({ includeFrames });
      if (!hit) {
        log({ code: "portal_challenge_resolved", polls: poll, waited_ms: poll * pollMs });
        return null;
      }
      if (!hit.soft) {
        return holdLimit(hit.check, { matched: hit.matched });
      }
    }
    return holdLimit(hit.check, { matched: hit.matched });
  }

  /** A challenge address, then a challenge title, on the page itself (the login page checks both). */
  async function pageChallenge() {
    return resolveChallenge({ includeFrames: false });
  }

  async function bodyChallenge(body, source) {
    const matched = challengeMatch(body);
    return matched ? holdLimit("body", { matched, source }) : null;
  }

  async function assertSession({ allowLogin = false } = {}) {
    if (pace.held()) throw pace.held();
    const checkPageUrl = () => {
      let url = "";
      try { url = page.url(); } catch (_) { url = ""; }
      if (!allowLogin && /Login\.aspx/i.test(url)) throw new SessionEndedError("Accela session ended");
      if (/Error\.aspx/i.test(url)) throw new PortalChangedError("Accela opened an error page");
    };
    checkPageUrl();
    const hold = await resolveChallenge({ includeFrames: true });
    if (hold) throw hold;
    checkPageUrl();
  }

  async function paced(action, { allowLogin = false } = {}) {
    const before = pace.interval();
    await pace.wait();
    const started = Date.now();
    try {
      return await action();
    } finally {
      pace.note(Date.now() - started);
      const after = pace.interval();
      if (after !== before) log({ code: "pace", interval_ms: after });
      await assertSession({ allowLogin });
    }
  }

  /** Page address without query or fragment, and the page title: enough to tell a blank page from a changed one. */
  async function pageLabel() {
    let where = "unknown";
    try {
      const u = new URL(page.url());
      where = `${u.origin}${u.pathname}`;
    } catch (_) { /* an unparsable address is reported as unknown */ }
    const title = String(await page.title().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 80);
    return { url: where, title };
  }

  async function login() {
    const entry = arlingtonLoginUrl(loginUrl) || `${BASE}/Login.aspx`;
    const userSel = "#ctl00_PlaceHolderMain_LoginBox_txtUserId, input[name*='txtUserId'], #username";
    const passSel = "#ctl00_PlaceHolderMain_LoginBox_txtPassword, input[name*='txtPassword'], #passwordRequired";
    const formWaitMs = readMs(env, "PERMIT_SYNC_ARLINGTON_LOGIN_FORM_WAIT_MS", 20000);
    const retryWaitMs = readMs(env, "PERMIT_SYNC_ARLINGTON_LOGIN_RETRY_WAIT_MS", 5000);
    const attempts = 3;
    let form = null;
    for (let attempt = 1; attempt <= attempts && !form; attempt += 1) {
      await paced(async () => {
        try {
          await page.goto(entry, { waitUntil: "commit", timeout: 90000 });
        } catch (err) {
          const hold = await pageChallenge();
          if (hold) throw hold;
          throw err;
        }
      }, { allowLogin: true });
      const deadline = Date.now() + formWaitMs;
      do {
        for (const ctx of [page, ...page.frames()]) {
          const user = ctx.locator(userSel).first();
          const pass = ctx.locator(passSel).first();
          if ((await user.count().catch(() => 0)) && (await pass.count().catch(() => 0))) {
            form = { user, pass, ctx };
            break;
          }
        }
        if (!form && Date.now() < deadline) await page.waitForTimeout(400);
      } while (!form && Date.now() < deadline);
      if (form) break;
      const hold = await pageChallenge();
      if (hold) throw hold;
      const where = await pageLabel();
      log({ code: "login_form_missing", attempt, of: attempts, url: where.url, title: where.title });
      if (attempt === attempts) {
        // No form is a portal that did not render it, not a refused password, so it must not count toward the auto-pause.
        throw new TransientError(`Accela login form was not found after ${attempts} tries (page ${where.url}, title "${where.title}")`);
      }
      await page.waitForTimeout(retryWaitMs);
    }
    await form.user.fill(username);
    await form.pass.fill(password);
    await paced(() => form.ctx.locator("#ctl00_PlaceHolderMain_LoginBox_btnLogin, button:has-text('Sign In'), input[type='submit']").first().click(), { allowLogin: true });
    await page.waitForURL(/Dashboard|MyRecords|CapDetail/i, { timeout: 45000 }).catch(() => {});
    if (/Login\.aspx|login-panel/i.test(page.url())) throw new AuthError("Accela login did not leave the login page");
    await assertSession();
    log({ code: "login_ok" });
  }

  async function moduleIsOpen(moduleName) {
    return page.evaluate(new Function("name", `${sectionScript()}
      const found = section(name);
      return Boolean(found && found.grid && found.grid.offsetParent !== null && visibleShowing(found.box));
    `), moduleName).catch(() => false);
  }

  function sectionScript() {
    return `function section(name) {
      const gridId = name === "Zoning" ? "CapList4_gdvPermitList" : "CapList2_gdvPermitList";
      const headerId = name === "Zoning" ? "SectionHeader4_imgCollapseOrExpand" : "SectionHeader2_imgCollapseOrExpand";
      const grid = document.querySelector('[id*="' + gridId + '"]');
      const toggle = document.querySelector('img[id*="' + headerId + '"]');
      let box = grid ? grid.parentElement : null;
      while (box && box !== document.body && box.querySelectorAll('table[id*="gdvPermitList"]').length < 2) {
        if (/Showing\\s+\\d+\\s*-/.test(box.innerText || "")) break;
        const parent = box.parentElement;
        if (!parent || parent.querySelectorAll('table[id*="gdvPermitList"]').length >= 2) break;
        box = parent;
      }
      return { grid, toggle, box, head: toggle };
    }
    function visibleShowing(box) {
      if (!box) return null;
      const nodes = [box, ...box.querySelectorAll("td, span, div")];
      for (const el of nodes) {
        if (el !== box && el.offsetParent === null) continue;
        const text = String(el.innerText || "").replace(/\\s+/g, " ").trim();
        if (text.length > 48) continue;
        const match = /Showing\\s+(\\d+)\\s*-\\s*(\\d+)\\s+of\\s+(\\d+)/i.exec(text);
        if (!match) continue;
        const from = Number(match[1]);
        const to = Number(match[2]);
        return { from, to, total: Number(match[3]), pageSize: to - from + 1 };
      }
      return null;
    }`;
  }

  async function openModule(moduleName) {
    await assertSession();
    const open = /MyRecordsCap\.aspx/i.test(page.url()) ? await moduleIsOpen(moduleName) : false;
    const step = recordsNavigation({ url: page.url(), moduleOpen: open });
    if (step === "ready") return;
    if (step === "reload") {
      await paced(() => page.goto(RECORDS, { waitUntil: "domcontentloaded", timeout: 45000 }));
    }
    const opened = await paced(() => page.evaluate(new Function("name", `${sectionScript()}
      const found = section(name);
      if (!found || !found.grid || !found.toggle) return "missing";
      if (found.grid.offsetParent !== null && found.box && /Showing\\s+\\d+\\s*-/.test(found.box.innerText || "")) return "open";
      const target = found.toggle.closest("a, button") || found.toggle;
      target.scrollIntoView({ block: "center" });
      target.click();
      return "clicked";
    `), moduleName));
    if (opened === "missing") throw new PortalChangedError(`${moduleName} was not on My Records`);
    const visible = await page.waitForFunction(new Function("name", `${sectionScript()}
      const found = section(name);
      if (!found || !found.grid || !found.box) return false;
      return Boolean(found.grid.offsetParent !== null && /Showing\\s+\\d+\\s*-/.test(found.box.innerText || ""));
    `), moduleName, { timeout: 20000 }).then(() => true).catch(() => false);
    if (!visible) throw new PortalChangedError(`${moduleName} permits did not open`);
    await assertSession();
  }

  async function sectionHtml(moduleName) {
    return page.evaluate(new Function("name", `${sectionScript()}
      const found = section(name);
      return found && found.box ? found.box.innerHTML : "";
    `), moduleName);
  }

  async function listRecords(moduleName, pageNumber) {
    await openModule(moduleName);
    let fullPageSize = null;
    if (pageNumber > 1) {
      const shown = await page.evaluate(new Function("name", `${sectionScript()}
        const found = section(name);
        return visibleShowing(found && found.box);
      `), moduleName);
      const pageSize = (shown && shown.pageSize) || 10;
      fullPageSize = pageSize;
      const expectedFrom = ((pageNumber - 1) * pageSize) + 1;
      if (shown && shown.total && expectedFrom > shown.total) {
        throw new PortalChangedError(`${moduleName} has no page ${pageNumber}`);
      }
      const handle = await page.evaluateHandle(new Function("arg", `${sectionScript()}
        const found = section(arg.name);
        const root = found && found.box ? found.box : null;
        if (!root) return null;
        return [...root.querySelectorAll("a")].find((a) => {
          const href = a.getAttribute("href") || "";
          const box = a.getBoundingClientRect();
          return a.textContent.trim() === String(arg.n)
            && /gdvPermitList\\$ctl/i.test(href)
            && !/btnExport|btnAddCollection|btnStatus|btnRenewal/i.test(href)
            && box.width > 0 && box.height > 0;
        }) || null;
      `), { n: pageNumber, name: moduleName });
      const link = handle.asElement();
      if (!link) throw new PortalChangedError(`${moduleName} page ${pageNumber} was not found`);
      await link.scrollIntoViewIfNeeded().catch(() => {});
      await paced(() => Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => null),
        link.click({ timeout: 15000 }),
      ]));
      const arrived = await page.waitForFunction(new Function("arg", `${sectionScript()}
        const found = section(arg.name);
        const shown = visibleShowing(found && found.box);
        return Boolean(found && found.grid && found.grid.offsetParent !== null && shown && shown.from === arg.from);
      `), { name: moduleName, from: expectedFrom }, { timeout: 20000 }).then(() => true).catch(() => false);
      if (!arrived) {
        const actual = await page.evaluate(new Function("name", `${sectionScript()}
          const found = section(name);
          return visibleShowing(found && found.box);
        `), moduleName).catch(() => null);
        throw new PortalChangedError(`${moduleName} page ${pageNumber} showed ${actual && actual.from != null ? actual.from : "no range"} instead of ${expectedFrom}`);
      }
      await assertSession();
    }
    const parsed = parseMyRecords(await sectionHtml(moduleName), moduleName);
    if (!Number.isInteger(parsed.total)) throw new PortalChangedError(`${moduleName} listing has no total`);
    const expectedFrom = ((pageNumber - 1) * (fullPageSize || parsed.pageSize || 10)) + 1;
    if (parsed.from !== null && parsed.from !== expectedFrom) {
      throw new PortalChangedError(`${moduleName} opened page range ${parsed.from} instead of ${expectedFrom}`);
    }
    return { rows: parsed.rows, total: parsed.total, pageSize: parsed.pageSize || parsed.rows.length || 10 };
  }

  async function recordListsShown() {
    return page.evaluate(() => Boolean(document.querySelector('[id*="CapList2_gdvPermitList"], [id*="CapList4_gdvPermitList"]'))).catch(() => false);
  }

  /**
   * My Records with neither the Building nor the Zoning list is a session that lost the account, not a record
   * missing from it. After one reload it ends the run as a lost session, so the next attempt logs in again.
   */
  async function firstRecordsPage(moduleName) {
    try {
      return await listRecords(moduleName, 1);
    } catch (err) {
      if (!(err instanceof PortalChangedError) || await recordListsShown()) throw err;
    }
    await paced(() => page.goto(RECORDS, { waitUntil: "domcontentloaded", timeout: 45000 }));
    if (!(await recordListsShown())) throw new SessionEndedError("Accela My Records showed no record lists");
    return listRecords(moduleName, 1);
  }

  function recordNumber(record) {
    return String((record && (record.permit_number || (record.fields && record.fields.permit_number))) || "");
  }

  async function recordIsOpen(record) {
    const number = recordNumber(record);
    const parsed = parsePortalRecordId(record && (record.portal_record_id || record));
    if (!parsed || !/CapDetail\.aspx/i.test(page.url())) return false;
    const url = page.url();
    if (!url.includes(`capID1=${parsed.cap1}`) || !url.includes(`capID3=${parsed.cap3}`)) return false;
    if (!new RegExp(`Module=${parsed.module}`, "i").test(url)) return false;
    if (!number) return true;
    return page.evaluate((wanted) => (document.body ? document.body.innerText || "" : "").includes(wanted), number).catch(() => false);
  }

  /** A 2-4 s jittered pause before a record link is clicked, as a person reading the list would take. */
  async function readingPause() {
    const min = readMs(env, "PERMIT_SYNC_ARLINGTON_OPEN_PAUSE_MIN_MS", 2000);
    const max = Math.max(min, readMs(env, "PERMIT_SYNC_ARLINGTON_OPEN_PAUSE_MAX_MS", 4000));
    const ms = Math.min(max, min + Math.floor(random() * (max - min + 1)));
    if (ms > 0) await page.waitForTimeout(ms);
    return ms;
  }

  async function clickRecordInModule(moduleName, number, { pause = false } = {}) {
    const handle = await page.evaluateHandle(new Function("arg", `${sectionScript()}
      const found = section(arg.module);
      const root = found && found.box ? found.box : null;
      if (!root) return null;
      return [...root.querySelectorAll("a")].find((a) => {
        const text = (a.textContent || "").replace(/\\s+/g, " ").trim();
        const href = a.getAttribute("href") || "";
        const box = a.getBoundingClientRect();
        return text === arg.number && /CapDetail\\.aspx/i.test(href) && !/queryproject|logout|signout/i.test(href) && box.width > 0 && box.height > 0;
      }) || null;
    `), { module: moduleName, number });
    if (pause && handle && typeof handle.asElement === "function" && handle.asElement()) await readingPause();
    return clickHandle(handle);
  }

  /** Opens the record from its own Building or Zoning list on My Records (up to 12 pages). */
  async function openFromList(record, parsed, number, { pause = false } = {}) {
    const first = await firstRecordsPage(parsed.module);
    const pageSize = first.pageSize || 10;
    const pages = Math.max(1, Math.ceil((first.total || 0) / pageSize));
    for (let pageNo = 1; pageNo <= pages && pageNo <= 12; pageNo += 1) {
      if (pageNo > 1) await listRecords(parsed.module, pageNo);
      const opened = await clickRecordInModule(parsed.module, number, { pause });
      if (opened && await recordIsOpen(record)) return true;
    }
    return false;
  }

  async function openDirect(record, id, number) {
    await paced(() => page.goto(capUrl(id), { waitUntil: "domcontentloaded", timeout: 45000 }));
    if (number) {
      await page.waitForFunction((wanted) => (document.body ? document.body.innerText || "" : "").includes(wanted), number, { timeout: 8000 }).catch(() => null);
    }
    return recordIsOpen(record);
  }

  const SESSION_STOPS = new Set(["session_ended", "safety_violation", "rate_limited", "auth_failed"]);
  let recordsOpened = 0;

  /**
   * The first record of a session is opened by clicking its number on My Records after a short pause, as the portal
   * user does; its direct URL is the fallback when the list link is not found. Later records try the direct URL
   * first and then their list. A lost session, a guard refusal or a rate limit still ends the run.
   */
  async function focusRecord(record) {
    const id = record && (record.portal_record_id || record);
    if (focused === id && await recordIsOpen(record)) {
      await assertSession();
      return;
    }
    const number = recordNumber(record);
    const parsed = parsePortalRecordId(id);
    const opened = async () => {
      focused = id;
      recordsOpened += 1;
      await assertSession();
    };
    if (recordsOpened === 0 && parsed && number) {
      let listError = null;
      try {
        // A fresh My Records: after discovery the list may still show a later page.
        if (/MyRecordsCap\.aspx/i.test(page.url())) await paced(() => page.goto(RECORDS, { waitUntil: "domcontentloaded", timeout: 45000 }));
        if (await openFromList(record, parsed, number, { pause: true })) return opened();
      } catch (err) {
        if (SESSION_STOPS.has(err && err.code)) throw err;
        listError = err;
      }
      log({ code: "record_list_fallback", reason: listError ? String(listError.message || "").slice(0, 120) : "list link not found" });
      if (await openDirect(record, id, number)) return opened();
      if (listError instanceof PortalChangedError) throw listError;
      throw new PortalChangedError("the record did not open from its module list");
    }
    if (await openDirect(record, id, number)) return opened();
    if (parsed && number && await openFromList(record, parsed, number)) return opened();
    throw new PortalChangedError("the record did not open from its module list");
  }

  async function clickHandle(handle, target = page) {
    const link = handle.asElement();
    if (!link) {
      await handle.dispose().catch(() => {});
      return false;
    }
    try {
      await link.scrollIntoViewIfNeeded().catch(() => {});
      const click = (opts) => Promise.all([
        target.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => null),
        link.click(opts),
      ]);
      return await paced(() => click({ timeout: 8000 })).then(() => true).catch(async (err) => {
        const msg = String(err && err.message);
        if (!/not stable|timeout|detached|intercept/i.test(msg)) throw err;
        await page.waitForTimeout(600);
        // A hidden tab is not clicked with force: that reports success and leaves the panel closed.
        if (/waiting for element to be visible|element is not visible/i.test(msg) && !/intercept/i.test(msg)) {
          return paced(() => click({ timeout: 8000 })).then(() => true).catch(() => false);
        }
        return paced(() => link.click({ force: true, timeout: 8000 })).then(() => true).catch(() => false);
      });
    } finally {
      await handle.dispose().catch(() => {});
    }
  }

  async function clickNamed(name) {
    await assertSession();
    const handle = await page.evaluateHandle((label) => {
      const matches = (a) => {
        const text = (a.textContent || "").replace(/\s+/g, " ").trim();
        return (text === label || text.startsWith(`${label} (`)) && a.offsetParent !== null && !/queryproject/i.test(a.getAttribute("href") || "");
      };
      return [...document.querySelectorAll("a")].find((a) => matches(a)) || null;
    }, name);
    return clickHandle(handle);
  }

  async function expandRecordInfo() {
    const hidden = await page.evaluate(() => {
      const link = [...document.querySelectorAll("a")].find((a) => (a.textContent || "").replace(/\s+/g, " ").trim() === "Processing Status");
      return !link || link.offsetParent === null;
    });
    if (!hidden) return;
    await clickNamed("Record Info");
    await page.waitForFunction(() => {
      const link = [...document.querySelectorAll("a")].find((a) => (a.textContent || "").replace(/\s+/g, " ").trim() === "Processing Status");
      return Boolean(link && link.offsetParent !== null);
    }, { timeout: 15000 }).catch(() => null);
    await assertSession();
  }

  async function clickVisible(name) {
    const present = await page.evaluate((label) => {
      return [...document.querySelectorAll("a, button, span")].some((el) => {
        const text = (el.innerText || "").replace(/\s+/g, " ").trim();
        return text === label && text.length < 40 && el.offsetParent !== null;
      });
    }, name);
    if (!present) return false;
    const handle = await page.evaluateHandle((label) => {
      const el = [...document.querySelectorAll("a, button, span")].find((node) => {
        const text = (node.innerText || "").replace(/\s+/g, " ").trim();
        return text === label && text.length < 40 && node.offsetParent !== null;
      });
      return (el && (el.closest("a, button") || el)) || null;
    }, name);
    return clickHandle(handle);
  }

  async function workflowMarkup() {
    const html = await page.evaluate(() => {
      const names = ["Application Submittal", "Completeness Check", "Plan Review", "Final Review", "Issuance", "Inspection"];
      const panels = [...document.querySelectorAll("table, div, section")].filter((el) => {
        const text = el.innerText || "";
        const hits = names.filter((name) => text.includes(name)).length;
        return hits >= 2 && text.length < 180000;
      });
      panels.sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
      return panels[0] ? panels[0].innerHTML : "";
    }).catch(() => "");
    return html || page.content();
  }

  async function relatedMarkup() {
    const html = await page.evaluate(() => {
      const norm = (el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const visible = (el) => {
        if (!el || el.offsetParent === null) return false;
        const box = el.getBoundingClientRect();
        return box.width > 20 && box.height > 10;
      };
      const inNav = (el) => Boolean(el.closest("a, nav, [role='menu'], [role='menubar'], .ACA_TabRow, .ACA_SubMenu"));
      const heading = [...document.querySelectorAll("h1, h2, h3, h4, span, div, td, legend")].find((el) => (
        norm(el) === "Related Records" && visible(el) && !inNav(el)
      ));
      let root = heading ? heading.parentElement : null;
      while (root && root !== document.body) {
        const text = root.innerText || "";
        if (text.length > 40000) break;
        if (/Record Number/i.test(text) || /no related records|no records found/i.test(text)) return root.innerHTML;
        root = root.parentElement;
      }
      const tables = [...document.querySelectorAll("table")].filter((table) => {
        const text = table.innerText || "";
        return visible(table) && /Record Number/i.test(text) && text.length < 40000;
      });
      tables.sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
      if (tables[0]) return tables[0].outerHTML;
      // Accela's Related Records panel often renders a concise "No records found." message without repeating the heading.
      const emptyNodes = [...document.querySelectorAll("div, span, td, p, table")].filter((el) => {
        if (!visible(el) || inNav(el)) return false;
        const text = norm(el);
        return text.length > 0 && text.length <= 500 && /\b(?:no records found|no related records|there are no related records)\b/i.test(text);
      });
      emptyNodes.sort((a, b) => norm(a).length - norm(b).length);
      if (emptyNodes[0]) return emptyNodes[0].outerHTML;
      // Blank Related Records panel: a visible non-link heading with an empty section body.
      if (heading) {
        const box = heading.parentElement;
        const boxText = box ? norm(box) : "";
        if (box && boxText.length <= 200 && !/Loading\.\.\./i.test(boxText)) return box.innerHTML;
      }
      return "";
    }).catch(() => "");
    return html || "";
  }

  async function waitForRelatedMarkup(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let html = "";
    while (Date.now() < deadline) {
      html = await relatedMarkup();
      if (html) return html;
      await page.waitForTimeout(300);
    }
    return html;
  }

  async function expandWorkflow() {
    return expandProcessingStages(page, { paced });
  }

  async function cookieHeader(url) {
    const list = await launched.context.cookies(url);
    return list.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  function eplanFrame() {
    return page.frames().find((frame) => /\/PlanReviewIntegrated\//i.test(frame.url()) && !/SignIn|SignOut|QueryProject/i.test(frame.url()));
  }

  async function visiblePageText() {
    return page.evaluate(() => (document.body ? document.body.innerText || "" : "")).catch(() => "");
  }

  async function openEplan() {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt === 0) {
        const opened = await clickNamed("Plan Review");
        if (!opened) return { state: "missing" };
      } else {
        await page.waitForTimeout(3000);
        const existing = eplanFrame();
        const reclicked = await clickNamed("Plan Review");
        if (!reclicked && existing) {
          await existing.goto(existing.url(), { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => null);
        }
      }
      const deadline = Date.now() + 25000;
      let frame = null;
      while (Date.now() < deadline && !frame) {
        await assertSession();
        // Visible text only. The full page HTML includes the unused sentence in scripts and hidden markup,
        // and treating that as a finished ePlan read deletes previously stored ePlan files.
        const onPage = eplanPageState(await visiblePageText());
        if (onPage === "unused" || onPage === "no_approved_sets") {
          frame = eplanFrame();
          if (frame) break;
          if (Date.now() + 1500 >= deadline) return { state: onPage };
        } else if (onPage === "unavailable" || onPage === "gateway") {
          await page.waitForTimeout(2000);
          const again = eplanPageState(await visiblePageText());
          frame = eplanFrame();
          if (frame && !eplanPageState(await frame.evaluate(() => (document.body ? document.body.innerText || "" : "")).catch(() => ""))) break;
          if ((again === "unused" || again === "no_approved_sets") && !frame && Date.now() + 1500 >= deadline) return { state: again };
          if ((again === "unavailable" || again === "gateway") && Date.now() + 1500 >= deadline) {
            if (attempt === 0) {
              log({ code: "eplan_retry", attempt: 1, state: again || onPage });
              frame = null;
              break;
            }
            return { state: again || onPage };
          }
          frame = null;
        } else {
          frame = eplanFrame();
        }
        if (!frame) await page.waitForTimeout(500);
      }
      if (!frame) {
        const onPage = eplanPageState(await visiblePageText());
        if (onPage === "unused" || onPage === "no_approved_sets") return { state: onPage };
        if (attempt === 0) {
          log({ code: "eplan_retry", attempt: 1, state: onPage || "missing" });
          continue;
        }
        return { state: onPage || "missing" };
      }
      // Wait briefly for the ePlan iframe DOM to settle before inspecting its text.
      await frame.waitForFunction(() => (
        document.readyState !== "loading" && Boolean(document.body && (document.body.innerText || "").trim().length > 0)
      ), { timeout: 10000 }).catch(() => null);
      const frameText = () => frame.evaluate(() => (document.body ? document.body.innerText || "" : "")).catch(() => "");
      const state = eplanPageState(await frameText());
      if (state === "unused") return { state };
      if (state === "gateway" || state === "unavailable") {
        await page.waitForTimeout(2000);
        const again = eplanPageState(await frameText());
        if (!again) return { state: "open", frame };
        if (attempt === 0) {
          log({ code: "eplan_retry", attempt: 1, state: again });
          continue;
        }
        return { state: again };
      }
      return { state: "open", frame };
    }
    return { state: "missing" };
  }

  async function downloadIds(frame) {
    return frame.evaluate(() => [...document.querySelectorAll("input.img-button.docaction[name], input[title='Download'][name]")]
      .filter((el) => el.offsetParent !== null && /^\d{5,}$/.test(el.getAttribute("name") || ""))
      .map((el) => el.getAttribute("name"))
      .sort()).catch(() => []);
  }

  /**
   * The ePlan page keeps several grids in one document (#docset for plan sets, a hidden #RequiredDocuments for
   * Supporting Documents). Only the tables on screen belong to the folder being read.
   */
  async function visibleGridHtml(frame) {
    return frame.evaluate(() => {
      const shown = (el) => el.offsetParent !== null && el.getClientRects().length > 0;
      const tables = [...document.querySelectorAll("table")].filter((table) => shown(table));
      return tables.filter((table) => !tables.some((other) => other !== table && other.contains(table))).map((table) => table.outerHTML).join("\n");
    }).catch(() => "");
  }

  async function waitForDocumentGrid(frame, previousIds) {
    const prior = (previousIds || []).join(",");
    await frame.waitForFunction((before) => {
      const text = document.body ? document.body.innerText || "" : "";
      const ids = [...document.querySelectorAll("input.img-button.docaction[name], input[title='Download'][name]")]
        .filter((el) => el.offsetParent !== null && /^\d{5,}$/.test(el.getAttribute("name") || ""))
        .map((el) => el.getAttribute("name"))
        .sort()
        .join(",");
      const req = document.querySelector("#RequiredDocuments");
      const reqVisible = Boolean(req && req.offsetParent !== null && req.getClientRects().length > 0);
      const docset = document.querySelector("#docset");
      const docsetHidden = !docset || docset.offsetParent === null;
      const supportingRows = [...document.querySelectorAll("#RequiredDocuments tbody tr")].some((row) => row.offsetParent !== null && row.querySelector("input.filedelete"));
      const settled = /does not have approved plan sets|have been uploaded for this project|no documents|no data available in table/i.test(text)
        || supportingRows
        || (reqVisible && docsetHidden);
      if (/Loading\.\.\./.test(text) && !ids && !reqVisible) return false;
      if (!before) return Boolean(ids) || settled;
      return ids !== before || (settled && !ids) || (reqVisible && docsetHidden);
    }, prior, { timeout: 15000 }).catch(() => null);
  }

  async function folderHandle(frame, label) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const handle = await frame.evaluateHandle((name) => {
        const textOf = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
        const matches = (text) => text === name || text.startsWith(`${name} (`);
        const el = [...document.querySelectorAll("a, button, span, label, div[role], [role='tab'], [role='radio']")].find((node) => {
          const text = textOf(node);
          return matches(text) && text.length < 80 && node.offsetParent !== null && !/queryproject/i.test(node.getAttribute("href") || "");
        });
        if (!el) return null;
        const parent = el.closest("a, button");
        return parent && matches(textOf(parent)) ? parent : el;
      }, label).catch(() => null);
      if (handle && handle.asElement()) return handle;
      if (handle) await handle.dispose().catch(() => {});
      await frame.waitForTimeout(400);
    }
    return null;
  }

  async function clickLabel(frame, label) {
    const handle = await folderHandle(frame, label);
    if (handle && await clickHandle(handle, frame)) return true;
    const frames = [frame, ...frame.childFrames()];
    for (const candidate of frames) {
      const loc = candidate.getByText(label, { exact: true });
      const count = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(count, 6); i += 1) {
        const item = loc.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        await item.scrollIntoViewIfNeeded().catch(() => {});
        const clicked = await paced(() => Promise.all([
          candidate.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8000 }).catch(() => null),
          item.click({ timeout: 15000 }),
        ])).then(() => true).catch(() => false);
        if (clicked) return true;
      }
    }
    for (const candidate of [frame, ...frame.childFrames()]) {
      const handle = await candidate.evaluateHandle((name) => {
        const textOf = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
        return [...document.querySelectorAll("a, label, span, [role='radio'], [role='tab']")].find((node) => {
          const text = textOf(node);
          return (text === name || text.startsWith(`${name} (`)) && text.length < 80 && !/queryproject/i.test(node.getAttribute("href") || "");
        }) || null;
      }, label).catch(() => null);
      const el = handle && handle.asElement ? handle.asElement() : null;
      if (!el) {
        if (handle) await handle.dispose().catch(() => {});
        continue;
      }
      const clicked = await paced(() => el.click({ force: true, timeout: 8000 })).then(() => true).catch(() => false);
      await handle.dispose().catch(() => {});
      if (clicked) return true;
    }
    return false;
  }

  async function labelInFrame(frame, label) {
    const frames = [frame, ...frame.childFrames()];
    for (const candidate of frames) {
      const found = await candidate.evaluate((name) => [...document.querySelectorAll("a, label, span, [role='radio'], [role='tab']")].some((node) => {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        return text === name || text.startsWith(`${name} (`);
      }), label).catch(() => false);
      if (found) return true;
    }
    return false;
  }

  async function visibleSentence(frame, sentence) {
    return frame.evaluate((wanted) => [...document.querySelectorAll("td, div, span, p, li")].some((el) => {
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      return text === wanted && el.offsetParent !== null;
    }), sentence).catch(() => false);
  }

  async function supportingGridState(frame) {
    return frame.evaluate(() => {
      const shown = (el) => Boolean(el && el.offsetParent !== null && el.getClientRects().length > 0);
      const req = document.querySelector("#RequiredDocuments");
      const docset = document.querySelector("#docset");
      const requiredVisible = shown(req);
      const docsetHidden = !docset || !shown(docset);
      const reqText = req ? String(req.innerText || "").replace(/\s+/g, " ").trim() : "";
      const emptyMessage = (requiredVisible && /no data available|no supporting documents|no records|no documents/i.test(reqText))
        || [...document.querySelectorAll("td, div, span, p, li")].some((el) => shown(el) && /no supporting documents/i.test((el.textContent || "").replace(/\s+/g, " ").trim()));
      const radioChecked = [...document.querySelectorAll("input[type='radio'], [role='radio'], [role='tab'], li.active a, a.active")].some((node) => {
        const active = node.checked === true || node.getAttribute("aria-checked") === "true" || node.getAttribute("aria-selected") === "true" || /\bactive\b/i.test(node.className || "");
        if (!active) return false;
        const label = (node.labels && node.labels[0] && node.labels[0].textContent) || node.textContent || node.getAttribute("aria-label") || node.value || "";
        return /supporting/i.test(String(label));
      });
      return { requiredVisible, docsetHidden, emptyMessage, radioChecked };
    }).catch(() => ({ requiredVisible: false, docsetHidden: false, emptyMessage: false, radioChecked: false }));
  }

  async function nudgeSupportingControl(frame) {
    for (const candidate of [frame, ...frame.childFrames()]) {
      const triggered = await candidate.evaluate(() => {
        const textOf = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
        const matches = (t) => t === "Supporting Documents" || t.startsWith("Supporting Documents (");
        for (const label of document.querySelectorAll("label")) {
          if (!matches(textOf(label))) continue;
          const input = (label.htmlFor && document.getElementById(label.htmlFor)) || label.querySelector("input[type='radio'], input[type='checkbox']");
          if (input) {
            input.checked = true;
            input.click();
            input.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
          label.click();
          return true;
        }
        for (const node of document.querySelectorAll("a, button, [role='tab'], [role='radio']")) {
          if (!matches(textOf(node))) continue;
          if (/queryproject/i.test(node.getAttribute("href") || "")) continue;
          node.click();
          return true;
        }
        return false;
      }).catch(() => false);
      if (triggered) return true;
    }
    return false;
  }

  async function readEplanFolder(frame, label) {
    let activated = !label;
    if (label) {
      const before = await downloadIds(frame);
      const beforeDocs = parseEplanDocuments(await visibleGridHtml(frame)).map((row) => row.plandocid || row.deleteId).filter(Boolean).sort().join(",");
      activated = await clickLabel(frame, label);
      if (activated) {
        await waitForDocumentGrid(frame, before);
        const isSupporting = /supporting/i.test(label);
        const checkSwitched = async () => {
          const after = await downloadIds(frame);
          const sameGrid = after.join(",") === before.join(",");
          const emptySentence = isSupporting
            ? "No supporting documents have been uploaded for this project."
            : "This project does not have approved plan sets.";
          const emptyFolder = await visibleSentence(frame, emptySentence);
          const afterDocs = parseEplanDocuments(await visibleGridHtml(frame)).map((row) => row.plandocid || row.deleteId).filter(Boolean).sort().join(",");
          if (!isSupporting) return true;
          const sg = await supportingGridState(frame);
          if (sg.requiredVisible || sg.emptyMessage || emptyFolder || (sg.docsetHidden && sg.radioChecked)) return true;
          return !((beforeDocs && beforeDocs === afterDocs) || (before.length && sameGrid));
        };
        if (isSupporting && !(await checkSwitched())) {
          for (let retry = 0; retry < 2; retry += 1) {
            await page.waitForTimeout(600);
            await nudgeSupportingControl(frame);
            await waitForDocumentGrid(frame, before);
            if (await checkSwitched()) break;
          }
          if (!(await checkSwitched())) activated = false;
        }
      }
    }
    let html = await frame.content().catch(() => "");
    let rows = parseEplanDocuments(await visibleGridHtml(frame));
    const visibleText = await frame.evaluate(() => (document.body ? document.body.innerText || "" : "")).catch(() => "");
    const state = eplanPageState(visibleText);
    for (let i = 0; i < 20; i += 1) {
      const handle = await frame.evaluateHandle(() => {
        return [...document.querySelectorAll("a")].find((a) => /^next$/i.test((a.textContent || "").trim()) && a.offsetParent !== null && !/queryproject|signout/i.test(a.getAttribute("href") || "")) || null;
      }).catch(() => null);
      if (!handle) break;
      const clicked = await clickHandle(handle, frame);
      if (!clicked) break;
      html = await frame.content().catch(() => "");
      const extra = parseEplanDocuments(await visibleGridHtml(frame));
      if (!extra.length) break;
      rows = rows.concat(extra);
    }
    return { rows: activated ? rows : [], state, activated, html };
  }

  /**
   * Finds the visible document-type filter <select> on Approved Documents.
   * Ignores hidden selects, DataTables page-size selects (10/25/50/100/All), and upload form selects.
   */
  async function findDocTypeSelectIndex(frame) {
    return frame.evaluate(() => {
      const selects = [...document.querySelectorAll("select")];
      const candidates = [];
      for (let idx = 0; idx < selects.length; idx += 1) {
        const el = selects[idx];
        if (el.offsetParent === null || el.getClientRects().length === 0) continue;
        const meta = `${el.id || ""} ${el.name || ""} ${el.className || ""}`;
        if (/_length\b|pagesize|page_size|upload/i.test(meta)) continue;
        if (el.closest(".dataTables_length")) continue;
        const form = el.closest("form, .upload-panel, #RequiredDocuments, [id*='upload' i]");
        if (form && form.querySelector("input[type='file']")) continue;
        const labels = [...el.options].map((o) => String(o.textContent || "").replace(/\s+/g, " ").trim()).filter((t) => t && !/^select\b|^choose\b|^--/i.test(t));
        if (labels.length < 2) continue;
        if (labels.every((t) => /^(?:\d+|all|-1)$/i.test(t))) continue;
        if (labels.every((t) => /^(?:all\s+)?(?:review\s+)?cycle\s*\d*$/i.test(t))) continue;
        const preferred = labels.some((t) => /Plan Set and Reference Documents/i.test(t));
        candidates.push({ idx, preferred });
      }
      const best = candidates.find((c) => c.preferred) || candidates[0];
      return best ? best.idx : -1;
    }).catch(() => -1);
  }

  async function readDocumentTypes(frame, parentKey) {
    const idx = await findDocTypeSelectIndex(frame);
    if (idx < 0) return null;
    const select = frame.locator("select").nth(idx);
    const count = await select.locator("option").count().catch(() => 0);
    if (count <= 1) return null;
    const folders = [];
    let complete = true;
    for (let i = 0; i < count; i += 1) {
      const label = ((await select.locator("option").nth(i).textContent().catch(() => "")) || "").trim();
      if (!label || /^select\b|^choose\b|^--/i.test(label)) continue;
      const value = await select.locator("option").nth(i).getAttribute("value").catch(() => null);
      const before = await downloadIds(frame);
      const selected = await select.inputValue().catch(() => "");
      let changed = selected === value && before.length > 0;
      if (!changed) {
        await paced(async () => {
          changed = await select.selectOption(value ? { value } : { index: i }).then(() => true).catch(() => false);
        });
      }
      if (!changed) {
        complete = false;
        break;
      }
      await waitForDocumentGrid(frame, selected === value ? [] : before);
      const html = await frame.content().catch(() => "");
      const gridHtml = await visibleGridHtml(frame);
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || String(i);
      folders.push({ key: `${parentKey}:${slug}`, name: label, rows: parseEplanDocuments(gridHtml), state: eplanPageState(html) });
    }
    return { complete, folders };
  }

  /**
   * Review Status & History: the ePlan DataTable #TableHistory. It pages; every page is read, to the last one.
   * Read only: the tab and the table's Next control are the only things clicked.
   */
  async function readReviewHistory(frame) {
    const opened = await clickLabel(frame, "Review Status & History");
    if (!opened) return { read: false, rows: [], error: "review status and history was not opened" };
    const snapshot = () => frame.evaluate(() => {
      const table = document.querySelector("#TableHistory");
      return table ? table.outerHTML : "";
    }).catch(() => "");
    const deadline = Date.now() + 15000;
    let html = "";
    let rows = [];
    while (Date.now() < deadline) {
      html = await snapshot();
      rows = parseReviewHistory(html);
      if (rows.length || /no data available/i.test(html)) break;
      await page.waitForTimeout(500);
    }
    if (!html) return { read: false, rows: [], error: "review status and history table was not found" };
    const all = [...rows];
    let pages = 1;
    for (; pages < 40; pages += 1) {
      const next = await frame.evaluateHandle(() => {
        const a = document.querySelector("#TableHistory_next, #TableHistory_wrapper a.paginate_button.next");
        return a && a.offsetParent !== null && !/disabled/i.test(a.className || "") ? a : null;
      }).catch(() => null);
      if (!next || !next.asElement()) {
        if (next) await next.dispose().catch(() => {});
        break;
      }
      const before = html;
      if (!(await clickHandle(next, frame))) return { read: false, rows: fillCycleDates(all), error: "review status and history page was not opened", pages };
      let changed = false;
      for (let i = 0; i < 20 && !changed; i += 1) {
        await page.waitForTimeout(300);
        html = await snapshot();
        changed = html !== before;
      }
      if (!changed) return { read: false, rows: fillCycleDates(all), error: "review status and history did not move to the next page", pages };
      all.push(...parseReviewHistory(html));
    }
    return { read: true, rows: fillCycleDates(all), pages };
  }

  async function readCommentApi(frame, record) {
    const project = String((record && (record.permit_number || (record.fields && record.fields.permit_number))) || "").trim();
    if (!project) return [];
    let origin = "";
    try { origin = new URL(frame.url()).origin; } catch (_) { return []; }
    const url = `${origin}/PlanReviewPortalService/api/PlanReviewData/Comments?identifier=${encodeURIComponent(project)}`;
    const res = await paced(() => page.request.get(url, { timeout: 45000 })).catch(() => null);
    if (!res || res.status() !== 200) return [];
    const text = await res.text().catch(() => "");
    const hold = await bodyChallenge(text, "comment_api");
    if (hold) throw hold;
    let json = null;
    try { json = JSON.parse(text); } catch (_) { return []; }
    const list = liftCommentRows(json);
    return list.map((row, index) => {
      const body = String(row.CommentText || row.commentText || row.Comment || row.comment || row.Text || row.text || row.Subject || row.subject || row.Description || row.description || "").replace(/\s+/g, " ").trim();
      // The portal's own reference (CPHD-PT-1, Z-PT-2, DHS-EH-1); the API pads its text fields with spaces.
      const id = String(row.CommentID || row.CommentNumber || row.commentNumber || row.CommentId || row.commentId || row.ID || row.Id || row.id || "").trim();
      if ((!body && !/^CB-\d+$/i.test(id)) || /[+{}]|Loading\.\.\./.test(body)) return null;
      return {
        id: id || `comment-${index + 1}`,
        status: String(row.Status || row.status || "").trim() || null,
        body: body.slice(0, 2000),
        department: String(row.ReviewGroup || row.reviewGroup || row.Group || row.group || "Review Comments").trim().slice(0, 120),
        fileName: String(row.Sheet || row.sheet || row.SheetNumber || row.sheetNumber || "").trim().slice(0, 80) || null,
        reviewedRaw: String(row.CommentDate || row.commentDate || row.Date || row.date || "").trim(),
        cycle: row.Cycle || row.cycle || row.ReviewCycle || row.reviewCycle || row.CycleNumber || row.cycleNumber || null,
      };
    }).filter(Boolean);
  }

  async function readProjectFields(frame) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const unity = page.frames().find((candidate) => /GetUnityForm/i.test(candidate.url()) && /readOnly=true/i.test(candidate.url()));
      const target = unity || frame;
      const text = await target.evaluate(() => (document.body ? document.body.innerText : "")).catch(() => "");
      if (/Project ID/i.test(text) && /Plan Review Project Name/i.test(text)) return parseProjectInformation(text);
      await page.waitForTimeout(400);
    }
    return [];
  }

  async function readPermit(record) {
    await focusRecord(record);
    await expandRecordInfo();
    if (await clickVisible("More Details")) await expandRecordInfo();
    let html = await page.content();
    let header = parseRecordHeader(html);
    if (!header.statusRaw) {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => null);
      await page.waitForTimeout(1200);
      await expandRecordInfo();
      html = await page.content();
      header = parseRecordHeader(html);
    }
    const info = parseInfoFields(html);
    // Read only: the Payments tab is a live fee page and is never opened.
    const paymentsOffered = await page.evaluate(() => [...document.querySelectorAll("a, button")].some((el) => (
      (el.textContent || "").replace(/\s+/g, " ").trim() === "Payments" && el.offsetParent !== null
    ))).catch(() => null);
    await expandRecordInfo();
    await clickNamed("Processing Status");
    let expanded = await expandWorkflow();
    let workflow = parseProcessingStatus(await workflowMarkup());
    if (!workflow.recognized) {
      await expandRecordInfo();
      await clickNamed("Processing Status");
      expanded = await expandWorkflow();
      workflow = parseProcessingStatus(await workflowMarkup());
    }
    workflow.expanded = expanded;

    await expandRecordInfo();
    const relatedOpen = await clickNamed("Related Records");
    const relatedHtml = relatedOpen ? await waitForRelatedMarkup() : "";
    const relatedRows = relatedHtml ? parseRelatedRecords(relatedHtml) : [];
    const related = relatedOpen && relatedHtml
      ? { read: true, rows: relatedRows, confirmedEmpty: relatedRows.length === 0 && relatedRecordsConfirmedEmpty(relatedHtml) }
      : { read: false, rows: [], confirmedEmpty: false, error: relatedOpen ? "related records panel was not read" : "related records were not opened" };
    const relatedProjectFields = relatedHtml ? projectInfoFromRelatedDump(relatedHtml) : [];
    await expandRecordInfo();
    const inspectionsOpen = await clickNamed("Inspections");
    let inspections = { read: false, rows: [], error: "inspections were not opened" };
    if (inspectionsOpen) {
      let html = await page.content();
      let rows = parseInspections(html);
      const expected = inspectionExpected(html);
      for (let pageNo = 2; expected && rows.length < expected && pageNo < 12; pageNo += 1) {
        const handle = await page.evaluateHandle((wantedPage) => {
          const heading = [...document.querySelectorAll("div, table, section, span")].find((el) => /Completed\s*\(\d+\)/.test(el.innerText || "") && (el.innerText || "").length < 80);
          let root = heading || document.body;
          const wanted = (a) => {
            const text = (a.textContent || "").replace(/\s+/g, " ").trim();
            const title = a.getAttribute("title") || "";
            const href = a.getAttribute("href") || "";
            const pageLink = text === String(wantedPage) || new RegExp(`Page\\$${wantedPage}(?:\\D|$)`, "i").test(href) || new RegExp(`^page\\s*${wantedPage}$`, "i").test(title);
            return (pageLink || /^Next\b/i.test(text)) && a.offsetParent !== null && !/schedule|queryproject|logout|signout/i.test(href);
          };
          while (root) {
            const links = [...root.querySelectorAll("a")].filter(wanted);
            const numbered = links.find((a) => {
              const text = (a.textContent || "").replace(/\s+/g, " ").trim();
              const title = a.getAttribute("title") || "";
              const href = a.getAttribute("href") || "";
              return text === String(wantedPage) || new RegExp(`Page\\$${wantedPage}(?:\\D|$)`, "i").test(href) || new RegExp(`^page\\s*${wantedPage}$`, "i").test(title);
            });
            if (numbered) return numbered;
            const next = links.find((a) => /^Next\b/i.test((a.textContent || "").replace(/\s+/g, " ").trim()));
            if (next) return next;
            if (root === document.body) break;
            root = root.parentElement;
          }
          return null;
        }, pageNo).catch(() => null);
        if (!handle) break;
        const clicked = await clickHandle(handle);
        if (!clicked) break;
        const extra = parseInspections(await page.content());
        const before = rows.length;
        for (const row of extra) {
          const same = rows.some((have) => (
            (row.inspectionId && have.inspectionId === row.inspectionId)
            || (!row.inspectionId && have.name === row.name && have.status === row.status && have.dateRaw === row.dateRaw)
          ));
          if (!same) rows.push(row);
        }
        if (rows.length === before) break;
      }
      inspections = {
        read: true,
        rows,
        expected,
        complete: inspectionsComplete(rows, expected),
        error: !inspectionsComplete(rows, expected) ? "inspection pages were not all read" : null,
      };
    }

    let reviews = null;
    const comments = await clickNamed("Review Comments");
    if (comments) {
      const rows = parseReviewComments(await page.content());
      reviews = { present: true, rows, complete: true };
    }

    const documents = [];
    const folders = [];
    let complete = true;
    let error = null;
    let attachmentFacts = { opened: false, count: 0, confirmedEmpty: false };
    await expandRecordInfo();
    let attachmentsOpen = await clickNamed("Attachments");
    if (!attachmentsOpen) {
      await expandRecordInfo();
      attachmentsOpen = await clickNamed("Attachments");
    }
    if (!attachmentsOpen) {
      complete = false;
      error = "attachments were not opened";
    } else {
      const frameDeadline = Date.now() + 15000;
      let frame = null;
      while (Date.now() < frameDeadline && !frame) {
        frame = page.frames().find((f) => /AttachmentsList\.aspx/i.test(f.url())) || null;
        if (!frame) await page.waitForTimeout(400);
      }
      frame = frame || page.mainFrame();
      await frame.waitForFunction(() => {
        const html = document.body ? document.body.innerHTML : "";
        const text = document.body ? document.body.innerText || "" : "";
        return /lnkFileName/i.test(html) || /No records found/i.test(text) || /Showing\s+\d+\s*-\s*\d+\s+of\s+\d+/i.test(text);
      }, { timeout: 15000 }).catch(() => null);
      let parsed = parseAccelaAttachments(await frame.content().catch(() => ""));
      let currentPage = (await activeAttachmentPage(frame)) || 1;
      let currentSig = attachmentRowsSignature(parsed.rows);
      const seenPageSigs = new Set(currentSig ? [currentSig] : []);
      const seenDocKeys = new Set();
      const rows = [];
      const appendAttachmentRows = (pageRows, pageNo) => {
        let added = 0;
        for (const row of pageRows) {
          const key = `${pageNo}|${row.eventTarget}`;
          if (seenDocKeys.has(key)) continue;
          seenDocKeys.add(key);
          rows.push({ ...row, pageNo });
          added += 1;
        }
        return added;
      };
      appendAttachmentRows(parsed.rows, currentPage);
      const total = parsed.showing && parsed.showing.total;
      const attachmentHtml = await frame.content().catch(() => "");
      const attachmentEmpty = /No records found/i.test(attachmentHtml);
      if (!rows.length && !attachmentEmpty && total !== 0) {
        complete = false;
        error = error || "attachment list was not ready";
      }
      if (rows.length) {
        for (let pageNo = 2; pageNo <= MAX_ATTACHMENT_PAGES; pageNo += 1) {
          if (Number.isInteger(total) && rows.length >= total) break;
          const handle = await findAttachmentPagerHandle(frame, pageNo, { allowNext: true });
          if (!handle) break;
          const clicked = await clickHandle(handle, frame);
          if (!clicked) break;
          const next = await waitForAttachmentPageChange(frame, {
            beforeSig: currentSig,
            beforePage: currentPage,
            expectedPage: pageNo,
          });
          if (!next.changed || !next.parsed.rows.length) break;
          if (seenPageSigs.has(next.sig) && next.page !== pageNo) break;
          seenPageSigs.add(next.sig);
          currentSig = next.sig;
          currentPage = next.page || pageNo;
          const added = appendAttachmentRows(next.parsed.rows, currentPage);
          if (!added) break;
        }
      }
      if (Number.isInteger(total) && rows.length !== total) {
        complete = false;
        error = "attachment pages were not all read";
      }
      attachmentFacts = { opened: true, count: rows.length, confirmedEmpty: rows.length === 0 && (attachmentEmpty || total === 0) };
      folders.push({ key: "accela", name: "Record Info", parent: null, filesCount: null, downloadable: null });
      folders.push({ key: "accela:attachments", name: "Attachments", parent: "accela", filesCount: rows.length, downloadable: true });
      for (const row of rows) {
        documents.push({
          portalFileId: formatAccelaPortalFileId(row.eventTarget, row.pageNo),
          folderKey: "accela:attachments",
          folderName: "Attachments",
          name: row.name,
          rawDate: row.rawDate,
          dateKind: "accela",
          sizeText: row.sizeText,
          downloadable: true,
          kind: "Attachment",
        });
      }
    }

    let projectInfo = { read: false, fields: [], error: "project information was not opened" };
    let reviewResultsRead = false;
    let reviewHistory = null;
    const eplan = await openEplan();
    if (eplan.state === "gateway") {
      complete = false;
      error = error || "eplan_gateway_timeout";
    } else if (eplan.state === "unavailable") {
      complete = false;
      error = error || "eplan documents were not available";
    } else if (eplan.state === "missing") {
      complete = false;
      error = error || "eplan was not opened from Plan Review";
    } else if (eplan.state === "unused") {
      folders.push({ key: "eplan", name: "ePlan Review", parent: null, filesCount: 0, downloadable: null });
      projectInfo = { read: true, fields: [] };
    } else {
      const project = await readEplanFolder(eplan.frame, "Project Information");
      const projectFields = project.activated ? await readProjectFields(eplan.frame) : [];
      projectInfo = project.activated
        ? { read: projectFields.length > 0, fields: projectFields, error: projectFields.length ? null : "project information fields were not read" }
        : { read: false, fields: [], error: "project information was not opened" };
      folders.push({ key: "eplan", name: "ePlan Review", parent: null, filesCount: null, downloadable: true });
      const stores = [
        { label: "Plans & Documents", folderKey: "eplan:plans", folderName: "Plans & Documents", parent: "eplan", dateKind: "accela", children: ["Plan Set Documents", "Supporting Documents"] },
        { label: "Review Results & Mark-ups", folderKey: "eplan:results", folderName: "Review Results & Mark-ups", parent: "eplan", dateKind: "accela" },
        { label: "Approved Documents", folderKey: "eplan:approved", folderName: "Approved Documents", parent: "eplan", dateKind: "eplan-grid" },
      ];
      for (const store of stores) {
        const read = await readEplanFolder(eplan.frame, store.label);
        if (!read.activated) {
          complete = false;
          error = error || `${store.label} was not opened`;
          continue;
        }
        if (read.state === "gateway") {
          complete = false;
          error = error || "eplan_gateway_timeout";
          continue;
        }
        const readHistory = async () => {
          if (store.folderKey !== "eplan:results" || reviewHistory) return;
          reviewHistory = await readReviewHistory(eplan.frame);
        };
        if (read.state === "no_approved_sets") {
          folders.push({ key: store.folderKey, name: store.folderName, parent: store.parent, filesCount: 0, downloadable: true });
          if (store.folderKey === "eplan:results") {
            reviewResultsRead = true;
            await readHistory();
          }
          continue;
        }
        if (store.folderKey === "eplan:results") {
          reviewResultsRead = true;
          if (!reviews || !reviews.rows.length) {
            await clickLabel(eplan.frame, "Review Comments");
            const commentRows = parseReviewComments(await commentMarkup(eplan.frame));
            const apiRows = commentRows.length ? [] : await readCommentApi(eplan.frame, record);
            const rows = commentRows.length ? commentRows : apiRows;
            reviews = rows.length
              ? { present: true, rows, complete: true }
              : { present: false, rows: [] };
          }
        }
        const typed = store.folderKey === "eplan:approved" ? await readDocumentTypes(eplan.frame, store.folderKey) : null;
        if (typed && !typed.complete) {
          complete = false;
          error = error || "an approved document type was not opened";
        }
        // Only flag an unhandled visible document-type <select> (ignoring hidden selects, DataTables page-size selects, and upload forms).
        const unhandledDocSelect = typed ? -1 : (store.folderKey === "eplan:approved" ? await findDocTypeSelectIndex(eplan.frame) : -1);
        if (unhandledDocSelect >= 0) {
          complete = false;
          error = error || "an ePlan document-type option was not opened";
        }
        // Plan Set Documents and Supporting Documents are separate grids, each with its own folder. The store's own
        // grid is the Plan Set tab, so it is filed only when neither child tab opened.
        const childReads = [];
        if (store.children) {
          for (const child of store.children) {
            const childRead = await readEplanFolder(eplan.frame, child);
            if (!childRead.activated) {
              const present = await labelInFrame(eplan.frame, child);
              if (!present) continue;
              complete = false;
              error = error || `${child} was not opened`;
              continue;
            }
            childReads.push({ name: child, key: `${store.folderKey}:${child.toLowerCase().replace(/[^a-z]+/g, "-")}`, rows: childRead.rows });
          }
        }
        folders.push({
          key: store.folderKey, name: store.folderName, parent: store.parent,
          filesCount: (typed && typed.folders.length) || childReads.length ? null : read.rows.length,
          downloadable: childReads.length ? childReads.some((c) => c.rows.some((r) => r.downloadable)) : read.rows.some((r) => r.downloadable),
        });
        const seen = new Set();
        const pushRow = (row, index, folderKey, folderName) => {
          const id = row.plandocid ? `eplan:${row.plandocid}` : `eplan-listed:${folderKey}:${index}:${row.name}`;
          if (seen.has(id) || documents.some((d) => d.portalFileId === id)) return;
          seen.add(id);
          documents.push({
            portalFileId: id,
            folderKey,
            folderName,
            name: row.name,
            rawDate: row.rawDate,
            dateKind: /supporting/i.test(folderName) ? "accela" : store.dateKind,
            downloadable: row.downloadable,
            revision: Number.isInteger(row.revision) ? row.revision : null,
            kind: folderName,
          });
        };
        if (typed && typed.folders.length) {
          for (const folder of typed.folders) {
            folders.push({ key: folder.key, name: folder.name, parent: store.folderKey, filesCount: folder.rows.length, downloadable: folder.rows.some((r) => r.downloadable) });
            folder.rows.forEach((row, index) => pushRow(row, index, folder.key, folder.name));
          }
        } else if (!childReads.length) {
          read.rows.forEach((row, index) => pushRow(row, index, store.folderKey, store.folderName));
        }
        for (const child of childReads) {
          folders.push({ key: child.key, name: child.name, parent: store.folderKey, filesCount: child.rows.length, downloadable: child.rows.some((r) => r.downloadable) });
          child.rows.forEach((row, index) => {
            // Supporting Documents show Delete only. They are listed, never downloaded.
            const limited = !row.plandocid && (row.supporting === true || /supporting/i.test(child.name));
            const id = row.plandocid
              ? `eplan:${row.plandocid}`
              : limited && row.deleteId ? `eplan-listed:${child.key}:${row.deleteId}` : `eplan-listed:${child.key}:${index}:${row.name}`;
            if (documents.some((d) => d.portalFileId === id)) return;
            documents.push({
              portalFileId: id, folderKey: child.key, folderName: child.name, name: row.name, rawDate: row.rawDate,
              dateKind: "accela", downloadable: row.downloadable,
              revision: Number.isInteger(row.revision) ? row.revision : null,
              kind: limited ? SUPPORTING_NO_DOWNLOAD : child.name,
            });
          });
        }
        await readHistory();
      }
    }

    if (!reviewHistory) {
      if (eplan.state === "unused") reviewHistory = { read: true, rows: [] };
      else reviewHistory = { read: false, rows: [], error: eplan.state === "open" ? "review status and history was not reached" : `plan review ${eplan.state || "was not opened"}` };
    }

    if (!reviews) {
      reviews = reviewResultsRead || eplan.state === "unused"
        ? { present: false, rows: [] }
        : {
          present: true,
          rows: [],
          complete: false,
          error: eplan.state === "unavailable"
            ? "plan review unavailable"
            : eplan.state === "missing"
              ? "plan review missing"
              : undefined,
        };
    }

    if (relatedProjectFields.length) {
      const have = new Set((projectInfo.fields || []).map((field) => field.label));
      const extra = relatedProjectFields.filter((field) => field && field.label && !have.has(field.label));
      if (extra.length) {
        projectInfo = { read: true, fields: (projectInfo.fields || []).concat(extra), error: null };
      }
    }

    log({
      code: "read_shape",
      step: `info=${info.length} address=${info.some((field) => /work location|address/i.test(field.label))} description=${info.some((field) => field.label === "Project Description")} related=${related.rows.length} inspections=${inspections.rows.length}/${inspections.expected === undefined ? "" : inspections.expected} workflow_children=${workflow.stages.reduce((sum, stage) => sum + stage.children.length, 0)} reviews=${reviews ? reviews.rows.length : 0} documents=${documents.length}`,
      state: error || eplan.state || "open",
    });

    return {
      module: (parsePortalRecordId(record.portal_record_id) || {}).module || null,
      header, info, workflow, reviews, reviewHistory, related, inspections, projectInfo,
      files: { read: true, complete, documents, folders, expectedDocuments: complete ? documents.length : null, error },
      portal: {
        attachments: attachmentFacts,
        payments: { offered: paymentsOffered === true ? true : null },
        planReview: { state: eplan.state, documents: documents.filter((doc) => String(doc.portalFileId).startsWith("eplan")).length },
      },
    };
  }

  async function nodeIsActionable(handle, minWidth = 1, minHeight = 1) {
    const el = handle && typeof handle.asElement === "function" ? handle.asElement() : null;
    if (!el) return false;
    return el.evaluate(browserActionable, { minWidth, minHeight }).catch(() => false);
  }

  async function readAttachmentList(candidate) {
    const element = await candidate.frameElement().catch(() => null);
    if (!element) return { frameVisible: false, list: { ready: false, reason: "form", links: [] } };
    await element.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const frameVisible = await nodeIsActionable(element, 40, 40);
    await element.dispose().catch(() => {});
    const handles = await candidate.$$("a").catch(() => []);
    const links = [];
    for (const handle of handles) {
      const href = await handle.getAttribute("href").catch(() => "");
      if (!/lnkFileName/i.test(href || "")) {
        await handle.dispose().catch(() => {});
        continue;
      }
      links.push({ href, visible: await nodeIsActionable(handle, 1, 1) });
      await handle.dispose().catch(() => {});
    }
    const snap = await candidate.evaluate(() => {
      const form = document.querySelector("form");
      const text = document.body ? document.body.innerText || "" : "";
      return {
        href: location.href,
        action: form ? (form.getAttribute("action") || "") : null,
        emptyText: /No records found/i.test(text) ? "No records found" : "",
      };
    }).catch(() => null);
    if (snap) snap.links = links;
    if (!snap) return { frameVisible, list: { ready: false, reason: "form", links: [] } };
    return { frameVisible, list: attachmentListState(snap) };
  }

  async function readyAttachmentFrame() {
    for (const candidate of page.frames()) {
      if (!/\/FileUpload\/AttachmentsList\.aspx/i.test(candidate.url())) continue;
      if (attachmentFrameAccepted(await readAttachmentList(candidate))) return candidate;
    }
    return null;
  }

  async function waitForAttachmentFrame(deadline) {
    let frame = null;
    while (Date.now() < deadline && !frame) {
      frame = await readyAttachmentFrame();
      if (!frame) await page.waitForTimeout(400);
    }
    return frame;
  }

  async function attachmentTabVisible() {
    const handle = await page.evaluateHandle(() => {
      const matches = (anchor) => {
        const text = (anchor.textContent || "").replace(/\s+/g, " ").trim();
        return (text === "Attachments" || text.startsWith("Attachments (")) && !/queryproject/i.test(anchor.getAttribute("href") || "");
      };
      return [...document.querySelectorAll("a")].find((anchor) => matches(anchor)) || null;
    }).catch(() => null);
    const visible = await nodeIsActionable(handle, 1, 1);
    if (handle) await handle.dispose().catch(() => {});
    return visible;
  }

  async function openAttachmentFrame() {
    let frame = await readyAttachmentFrame();
    if (frame) return frame;
    for (let attempt = 0; attempt < 2 && !frame; attempt += 1) {
      // After Plan Review the record URL is still open, but the attachment tab is covered.
      // Reload the cap once so the filename click is not aimed at a hidden iframe.
      if (attempt === 1 && focused) {
        await paced(() => page.goto(capUrl(focused), { waitUntil: "domcontentloaded", timeout: 45000 }));
      }
      await expandRecordInfo();
      if (!(await attachmentTabVisible())) continue;
      await clickNamed("Attachments");
      frame = await waitForAttachmentFrame(Date.now() + 15000);
    }
    return frame;
  }

  async function keepAttachmentQuery(frame) {
    const info = await frame.evaluate(() => {
      const form = document.querySelector("form");
      return { href: location.href, action: form ? (form.getAttribute("action") || "") : null };
    }).catch(() => null);
    if (!info || info.action === null) return false;
    const postUrl = attachmentPostUrl(info.href, info.action);
    if (!postUrl) return false;
    await frame.evaluate((url) => {
      const form = document.querySelector("form");
      if (form) form.action = url;
    }, postUrl).catch(() => null);
    return true;
  }

  async function activeAttachmentPage(frame) {
    return frame.evaluate(() => {
      const pagerLinks = [...document.querySelectorAll("a")].filter((a) => {
        const href = a.getAttribute("href") || "";
        return a.offsetParent !== null && /gdvAttachmentList/i.test(href) && !/lnkFileName/i.test(href);
      });
      const pagerRow = pagerLinks[0] ? pagerLinks[0].closest("tr.aca_pagination, tr") : null;
      if (!pagerRow) return null;
      for (const el of pagerRow.querySelectorAll("span, td")) {
        if (el.querySelector("a")) continue;
        const text = (el.textContent || "").trim();
        if (/^\d+$/.test(text)) return Number(text);
      }
      return null;
    }).catch(() => null);
  }

  async function findAttachmentPagerHandle(frame, targetPage, { allowNext = true } = {}) {
    const handle = await frame.evaluateHandle(({ wanted, allowNextFallback }) => {
      const links = [...document.querySelectorAll("a")].filter((a) => {
        const href = a.getAttribute("href") || "";
        return a.offsetParent !== null
          && /gdvAttachmentList/i.test(href)
          && !/lnkFileName|downloadselected|delete|upload|logout|signout|queryproject/i.test(href);
      });
      if (!links.length) return null;
      const numbered = links.find((a) => {
        const text = (a.textContent || "").replace(/\s+/g, " ").trim();
        const href = a.getAttribute("href") || "";
        return text === String(wanted) || new RegExp(`Page\\$${wanted}(?:\\D|$)`, "i").test(href);
      });
      if (numbered) return numbered;
      if (!allowNextFallback) return null;
      const next = links.find((a) => {
        const text = (a.textContent || "").replace(/\s+/g, " ").trim();
        const href = a.getAttribute("href") || "";
        return /^Next(?:\s|>|»|$)/i.test(text) || /Page\$Next/i.test(href);
      });
      if (next) return next;
      if (wanted > 10) {
        const dots = links.filter((a) => (a.textContent || "").trim() === "...");
        if (dots.length) return dots[dots.length - 1];
      }
      return null;
    }, { wanted: targetPage, allowNextFallback: allowNext }).catch(() => null);
    if (!handle) return null;
    if (!handle.asElement()) {
      await handle.dispose().catch(() => {});
      return null;
    }
    return handle;
  }

  async function waitForAttachmentPageChange(frame, { beforeSig, beforePage, expectedPage, timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let parsed = parseAccelaAttachments(await frame.content().catch(() => ""));
    let sig = attachmentRowsSignature(parsed.rows);
    let curPage = await activeAttachmentPage(frame);
    while (Date.now() < deadline) {
      const ready = (expectedPage && curPage === expectedPage && parsed.rows.length > 0)
        || (sig && beforeSig && sig !== beforeSig)
        || (curPage && beforePage && curPage !== beforePage && parsed.rows.length > 0);
      if (ready) return { changed: true, parsed, sig, page: curPage };
      await page.waitForTimeout(300);
      parsed = parseAccelaAttachments(await frame.content().catch(() => ""));
      sig = attachmentRowsSignature(parsed.rows);
      curPage = await activeAttachmentPage(frame);
    }
    const changed = (expectedPage && curPage === expectedPage && parsed.rows.length > 0)
      || (sig && beforeSig && sig !== beforeSig)
      || (curPage && beforePage && curPage !== beforePage && parsed.rows.length > 0);
    return { changed: Boolean(changed), parsed, sig, page: curPage };
  }

  async function navigateAttachmentPage(frame, targetPage) {
    let curPage = (await activeAttachmentPage(frame)) || 1;
    let curSig = attachmentRowsSignature(parseAccelaAttachments(await frame.content().catch(() => "")).rows);
    for (let step = 0; step < 15 && curPage !== targetPage; step += 1) {
      let handle = await findAttachmentPagerHandle(frame, targetPage, { allowNext: false });
      if (!handle) {
        if (targetPage < curPage) {
          handle = await findAttachmentPagerHandle(frame, 1, { allowNext: false });
        } else {
          handle = await findAttachmentPagerHandle(frame, curPage + 1, { allowNext: true });
        }
      }
      if (!handle) break;
      const clicked = await clickHandle(handle, frame);
      if (!clicked) break;
      const moved = await waitForAttachmentPageChange(frame, {
        beforeSig: curSig,
        beforePage: curPage,
        expectedPage: targetPage,
      });
      if (!moved.changed) break;
      curSig = moved.sig;
      curPage = moved.page || (targetPage < curPage ? 1 : curPage + 1);
    }
    return curPage;
  }

  async function findAttachmentLink(frame, eventTarget, fileName, targetPage = 1) {
    const wanted = String(fileName || "").replace(/\s+/g, " ").trim();
    const matchOnCurrentPage = async (allowExactTarget) => {
      const handles = await frame.$$("a").catch(() => []);
      let exact = null;
      let named = null;
      for (const handle of handles) {
        if (exact) {
          await handle.dispose().catch(() => {});
          continue;
        }
        const href = String(await handle.getAttribute("href").catch(() => "") || "");
        const fileLink = /lnkFileName/i.test(href) && !/downloadselected|queryproject|logout|signout/i.test(href);
        if (!fileLink || !(await nodeIsActionable(handle, 1, 1))) {
          await handle.dispose().catch(() => {});
          continue;
        }
        if (allowExactTarget && href.includes(eventTarget)) {
          exact = handle;
          continue;
        }
        if (!named && wanted) {
          const text = await handle.evaluate((anchor) => {
            const row = anchor.closest("tr");
            return ((row && row.innerText) || anchor.textContent || "").replace(/\s+/g, " ");
          }).catch(() => "");
          if (text.includes(wanted)) named = handle;
          else await handle.dispose().catch(() => {});
        } else {
          await handle.dispose().catch(() => {});
        }
      }
      if (exact) {
        if (named) await named.dispose().catch(() => {});
        return exact;
      }
      return named;
    };

    const desiredPage = Number.isInteger(targetPage) && targetPage > 1 ? targetPage : 1;
    let curPage = await navigateAttachmentPage(frame, desiredPage);
    const direct = await matchOnCurrentPage(curPage === desiredPage);
    if (direct) return direct;

    // Fallback: if files shifted pages, scan pages 1..MAX_ATTACHMENT_PAGES by filename.
    if (curPage !== 1) curPage = await navigateAttachmentPage(frame, 1);
    let curSig = attachmentRowsSignature(parseAccelaAttachments(await frame.content().catch(() => "")).rows);
    for (let pageNo = 1; pageNo <= MAX_ATTACHMENT_PAGES; pageNo += 1) {
      if (pageNo > 1) {
        const handle = await findAttachmentPagerHandle(frame, pageNo, { allowNext: true });
        if (!handle) return null;
        const clicked = await clickHandle(handle, frame);
        if (!clicked) return null;
        const moved = await waitForAttachmentPageChange(frame, {
          beforeSig: curSig,
          beforePage: curPage,
          expectedPage: pageNo,
        });
        if (!moved.changed) return null;
        curSig = moved.sig;
        curPage = moved.page || pageNo;
      }
      const found = await matchOnCurrentPage(curPage === desiredPage);
      if (found) return found;
    }
    return null;
  }

  async function downloadDocument(doc, opts = {}) {
    if (downloading) throw new SafetyViolationError("an Arlington download is already in progress");
    if (!opts.dest) throw new SafetyViolationError("an Arlington download has no destination");
    downloading = true;
    try {
      const id = String((doc && doc.portal_file_id) || "");
      if (id.startsWith("eplan:")) {
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt === 1 && focused) {
            await paced(() => page.goto(capUrl(focused), { waitUntil: "domcontentloaded", timeout: 45000 }));
          }
          let frame = eplanFrame();
          let opened = null;
          if (!frame) {
            opened = await openEplan();
            frame = (opened && opened.frame) || eplanFrame();
          }
          if (!frame) {
            await assertSession();
            // This file was listed in this sync, so a first miss reopens the record once. If Plan Review still
            // does not offer ePlan, the section is unavailable: nothing is recorded against the file.
            if (attempt === 1 && opened && SECTION_UNAVAILABLE_STATES.has(opened.state)) throw sectionUnavailableError(opened.state);
            lastError = new PortalChangedError("ePlan frame is not open");
            continue;
          }
          const token = await frame.locator("input[name='__RequestVerificationToken']").first().inputValue().catch(() => "");
          const client = {
            postForm: async (pathname, fields) => {
              await pace.wait();
              const res = await postPrepare(page.request, new URL(pathname, frame.url()).toString(), fields, prepareTimeoutMs);
              const hit = limitFromStatus({
                status: res.status(),
                resourceType: "document",
                retryAfter: res.headers()["retry-after"],
                url: res.url(),
              });
              if (hit) {
                pace.hold(hit);
                throw hit;
              }
              const text = await res.text();
              const hold = await bodyChallenge(text, "eplan_prepare");
              if (hold) throw hold;
              let json = null;
              try { json = JSON.parse(text); } catch (_) { json = null; }
              return { status: res.status(), json };
            },
            get: async (pathname, getOpts) => {
              await pace.wait();
              const streamed = await streamHttpToFile({
                url: new URL(pathname, frame.url()).toString(),
                headers: { cookie: await cookieHeader(frame.url()), accept: "*/*" },
                dest: getOpts && getOpts.dest,
                signal: opts.signal,
              });
              const hold = await bodyChallenge(streamed.header, "eplan_stream");
              if (hold) throw hold;
              return streamed;
            },
          };
          try {
            return await downloadEplanDocument(client, {
              plandocid: id.slice("eplan:".length),
              token,
              dest: opts.dest,
              pause: () => pace.wait(),
            });
          } catch (err) {
            if (err && (err.code === "session_ended" || err.code === "safety_violation" || err.code === "rate_limited")) throw err;
            lastError = err;
            if (retryEplanDownload(err, attempt)) continue;
            throw err;
          }
        }
        throw lastError || new PortalChangedError("ePlan frame is not open");
      }
      if (id.startsWith("accela:")) {
        const parsedId = parseAccelaPortalFileId(id);
        const eventTarget = (parsedId && parsedId.eventTarget) || "";
        const targetPage = (parsedId && parsedId.page) || 1;
        if (!/lnkFileName/i.test(eventTarget) || /logout|signout|queryproject|downloadselected|upload|delete/i.test(eventTarget)) {
          throw new SafetyViolationError("attachment target is not a file link");
        }
        let frame = null;
        let linkHandle = null;
        let link = null;
        let openError = "attachment list is not open";
        for (let attempt = 0; attempt < 2 && !link; attempt += 1) {
          if (linkHandle) await linkHandle.dispose().catch(() => {});
          frame = await openAttachmentFrame();
          if (!frame) {
            openError = "attachment list is not open";
            continue;
          }
          linkHandle = await findAttachmentLink(frame, eventTarget, doc.file_name, targetPage);
          link = linkHandle && linkHandle.asElement();
          if (!link) {
            openError = "attachment file link was not on the list";
            continue;
          }
          const posted = await keepAttachmentQuery(frame);
          if (!posted) {
            link = null;
            openError = "attachment form was not found";
            continue;
          }
          if (!(await nodeIsActionable(linkHandle, 1, 1))) {
            link = null;
            openError = "attachment file link was not visible";
            continue;
          }
          let responseType = "";
          let suggestedName = "";
          const onResponse = (res) => {
            try {
              if (res.request().method() !== "POST" || !/\/FileUpload\/AttachmentsList\.aspx/i.test(res.url())) return;
              const type = res.headers()["content-type"] || "";
              if (type) responseType = type.split(";")[0].trim();
            } catch (_) { /* the download event still carries the bytes */ }
          };
          page.on("response", onResponse);
          const downloadPromise = page.waitForEvent("download", { timeout: 45000 });
          downloadPromise.catch(() => {});
          try {
            await paced(() => link.click({ timeout: 8000, noWaitAfter: true })).catch((err) => {
              const msg = String(err && err.message);
              if (/download is starting|net::ERR_ABORTED/i.test(msg)) return;
              if (/element is not visible|Timeout 8000ms exceeded/i.test(msg)) {
                const hidden = new Error("attachment file link was not visible");
                hidden.code = "portal_changed";
                throw hidden;
              }
              throw err;
            });
            const download = await downloadPromise;
            try { suggestedName = String(download.suggestedFilename() || ""); } catch (_) { suggestedName = ""; }
            await download.saveAs(opts.dest);
          } catch (err) {
            if (err && err.code === "portal_changed" && /not visible/i.test(String(err.message)) && attempt === 0) {
              link = null;
              openError = "attachment file link was not visible";
              continue;
            }
            throw err;
          } finally {
            page.off("response", onResponse);
            await linkHandle.dispose().catch(() => {});
            linkHandle = null;
          }
          const header = Buffer.alloc(512);
          const fd = fs.openSync(opts.dest, "r");
          const read = fs.readSync(fd, header, 0, 512, 0);
          fs.closeSync(fd);
          const size = fs.statSync(opts.dest).size;
          const bytes = header.subarray(0, read);
          const hold = await bodyChallenge(bytes, "accela_attachment");
          if (hold) throw hold;
          if (isLoginPage(bytes)) throw new SessionEndedError("Accela session ended");
          const checked = classifyPortalBody({
            header: bytes, size, contentType: responseType || "application/octet-stream",
            fileName: suggestedName || (doc && doc.file_name) || "",
          });
          if (!checked.ok) throw new PortalChangedError(`accela_attachment_${checked.error}`);
          return { path: opts.dest, header: bytes, size, contentType: checked.contentType, endpoint: "accela_attachment" };
        }
        if (linkHandle) await linkHandle.dispose().catch(() => {});
        throw new PortalChangedError(openError);
      }
      throw new PortalChangedError("file is not an ePlan or Accela document");
    } finally {
      downloading = false;
    }
  }

  async function readInspections() {
    await expandRecordInfo();
    const inspectionsOpen = await clickNamed("Inspections");
    if (!inspectionsOpen) return { read: false, rows: [], error: "inspections were not opened" };
    let html = await page.content();
    let rows = parseInspections(html);
    const expected = inspectionExpected(html);
    for (let pageNo = 2; expected && rows.length < expected && pageNo < 12; pageNo += 1) {
      const handle = await page.evaluateHandle((wantedPage) => {
        const heading = [...document.querySelectorAll("div, table, section, span")].find((el) => /Completed\s*\(\d+\)/.test(el.innerText || "") && (el.innerText || "").length < 80);
        let root = heading || document.body;
        const wanted = (a) => {
          const text = (a.textContent || "").replace(/\s+/g, " ").trim();
          const title = a.getAttribute("title") || "";
          const href = a.getAttribute("href") || "";
          const pageLink = text === String(wantedPage) || new RegExp(`Page\\$${wantedPage}(?:\\D|$)`, "i").test(href) || new RegExp(`^page\\s*${wantedPage}$`, "i").test(title);
          return (pageLink || /^Next\b/i.test(text)) && a.offsetParent !== null && !/schedule|queryproject|logout|signout/i.test(href);
        };
        while (root) {
          const links = [...root.querySelectorAll("a")].filter(wanted);
          const numbered = links.find((a) => {
            const text = (a.textContent || "").replace(/\s+/g, " ").trim();
            const title = a.getAttribute("title") || "";
            const href = a.getAttribute("href") || "";
            return text === String(wantedPage) || new RegExp(`Page\\$${wantedPage}(?:\\D|$)`, "i").test(href) || new RegExp(`^page\\s*${wantedPage}$`, "i").test(title);
          });
          if (numbered) return numbered;
          const next = links.find((a) => /^Next\b/i.test((a.textContent || "").replace(/\s+/g, " ").trim()));
          if (next) return next;
          if (root === document.body) break;
          root = root.parentElement;
        }
        return null;
      }, pageNo).catch(() => null);
      if (!handle) break;
      const clicked = await clickHandle(handle);
      if (!clicked) break;
      const extra = parseInspections(await page.content());
      const before = rows.length;
      for (const row of extra) {
        const same = rows.some((have) => (
          (row.inspectionId && have.inspectionId === row.inspectionId)
          || (!row.inspectionId && have.name === row.name && have.status === row.status && have.dateRaw === row.dateRaw)
        ));
        if (!same) rows.push(row);
      }
      if (rows.length === before) break;
    }
    return {
      read: true,
      rows,
      expected,
      complete: inspectionsComplete(rows, expected),
      counts: rows.reduce((acc, row) => { acc[row.status] = (acc[row.status] || 0) + 1; return acc; }, {}),
    };
  }

  async function commentMarkup(frame) {
    const deadline = Date.now() + 8000;
    let html = "";
    while (Date.now() < deadline) {
      const parts = [];
      for (const candidate of [frame, ...frame.childFrames()]) parts.push(await candidate.content().catch(() => ""));
      html = parts.join("\n");
      if (new RegExp(COMMENT_ID.source).test(html) || /no comments have been/i.test(html)) return html;
      await page.waitForTimeout(400);
    }
    return html;
  }

  async function readGaps(record, options = {}) {
    const parts = new Set(options.parts || ["workflow", "inspections", "supporting", "reviews"]);
    await focusRecord(record);
    await expandRecordInfo();
    await clickNamed("Processing Status");
    const expanded = parts.has("workflow") ? await expandWorkflow() : false;
    const workflow = parseProcessingStatus(await workflowMarkup());
    workflow.expanded = expanded;
    const inspections = parts.has("inspections")
      ? await readInspections()
      : { read: false, rows: [], complete: false, expected: null };
    const eplan = parts.has("supporting") || parts.has("reviews") ? await openEplan() : { state: "skipped" };
    let supporting = { present: false, opened: false, rows: [], reason: eplan.state === "open" ? "not in the document" : "eplan was not opened" };
    let reviews = { present: false, rows: [], source: null, control: false };
    if (eplan.state === "open") {
      await clickLabel(eplan.frame, "Plans & Documents");
      const present = await labelInFrame(eplan.frame, "Supporting Documents");
      if (present) {
        const read = await readEplanFolder(eplan.frame, "Supporting Documents");
        const selected = await eplan.frame.evaluate(() => {
          const hit = [...document.querySelectorAll("input[type='radio'], [role='radio']")].find((node) => node.checked || node.getAttribute("aria-checked") === "true");
          const text = hit ? ((hit.labels && hit.labels[0] && hit.labels[0].textContent) || hit.getAttribute("aria-label") || hit.value || "") : "";
          return String(text).replace(/\s+/g, " ").trim().slice(0, 60);
        }).catch(() => "");
        supporting = {
          present: true,
          opened: read.activated,
          rows: read.activated ? read.rows : [],
          selected,
          reason: read.activated ? null : "the control did not open a separate grid",
        };
      }
      const results = parts.has("reviews") ? await readEplanFolder(eplan.frame, "Review Results & Mark-ups") : { activated: false, rows: [] };
      const control = parts.has("reviews") && await labelInFrame(eplan.frame, "Review Comments");
      if (control) await clickLabel(eplan.frame, "Review Comments");
      const commentRows = parts.has("reviews") ? parseReviewComments(await commentMarkup(eplan.frame)) : [];
      const apiRows = parts.has("reviews") && !commentRows.length ? await readCommentApi(eplan.frame, record) : [];
      const rows = commentRows.length ? commentRows : apiRows;
      reviews = {
        present: rows.length > 0,
        rows,
        source: commentRows.length ? "grid" : (apiRows.length ? "api" : null),
        control,
        letters: results.activated ? results.rows.length : 0,
      };
    }
    return { workflow, inspections, supporting, reviews, eplan: eplan.state };
  }

  await login();

  return {
    listRecords, readPermit, readGaps, focusRecord, downloadDocument,
    close: async () => { await launched.close().catch(() => {}); },
  };
}

module.exports = {
  createArlingtonLiveTransport, expandProcessingStages, arlingtonLoginUrl, capUrl,
  formatAccelaPortalFileId, parseAccelaPortalFileId, attachmentRowsSignature,
};
