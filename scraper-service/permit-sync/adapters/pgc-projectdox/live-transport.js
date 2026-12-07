"use strict";

/**
 * Live Playwright transport for Prince George's County ePlans. Same read contract as the DC and Montgomery
 * transports. Login, dashboard discovery and the project SSO hop call the existing manual scraper
 * (pgc-eplan-scraper.js). Observed logged in on 2026-11-23:
 *
 *   Dashboard  /Portal/Home/Index — My Projects, 10 rows per page. Project links are
 *              launchRemote('Frame.aspx?tab=projectStatusTab&ProjectID=<n>'). The red Open buttons are
 *              launchEForm(...autoAssignTask=true) and are never clicked.
 *   Project    /ProjectDoxWebUI/Project/Index. Tabs: Tasks, Files, Status, Info, Reports, Discuss, Reviews
 *              (Reviews is #correctionsTab).
 *   Reports    12 rows. Plan Review, Department Review Status, and Workflow Routing Slip render
 *              immediately. COM_RES, FIRE, All Logged Events, Combined Discussions, and User Activity
 *              stop on a View Report parameter form (APNO, dates, discussion type, or email). Those
 *              are stored as parameters_required and are not submitted.
 *   Status     GetWorkflowInstanceStatusData returns 404. The Status tab HTML is the source.
 *   Tasks      GetActiveWorkflowTaskList and GetWorkflowTaskList return 404. The Tasks grid is the source.
 *              Task Accept, Complete, and ProcessTask are not clicked.
 *   Files      viewFile opens Brava. Publish to PDF, then Export complete, then OK, opens
 *              GET /BravaServer/publishtoformat/.../pdf on port 8443 (verified on file 2751001).
 *              The publish call that creates that PDF is not a GET. Deep mode continues only
 *              POST and OPTIONS to that path. The files tab also opens the viewer with a
 *              document POST to /ProjectDox/ActiveXViewer.aspx. Deep mode continues that POST.
 *              Dropping it made the viewer leave the file, and the pass then treated the
 *              portal session as ended. Every other write stays dropped.
 *
 * Auth phase allows the login form and the SSO hop. After that every request goes through the shared
 * read-only guard. No logout is clicked.
 */

const path = require("node:path");
const safety = require("../../core/safety");
const {
  SafetyViolationError,
  AuthError,
  MfaRequiredError,
  CaptchaError,
  SessionEndedError,
  PortalChangedError,
  TransientError,
  RateLimitedError,
} = require("../../core/errors");
const { buildTenantUrl } = require("../dc-projectdox/routes");
const { extractProjectInfoFields, extractReviewCommentsReport } = require("../dc-projectdox/dom-extract");
const dcLive = require("../dc-projectdox/live-transport");
const { pageRetrieveFile } = require("../montgomery-projectdox/live-transport");
const { PGC } = require("../projectdox-tenants");
const pgcNorm = require("./normalize");

const DASHBOARD_URL = `${PGC.portalOrigin}/Portal/Home/Index`;
const ENTRY_URL = `${PGC.portalOrigin}/Portal/Login/Index/PGC-Prod`;
const TRAIL_MAX = 25;

const isTenantHost = (host) => PGC.hosts.includes(String(host || "").toLowerCase());

/**
 * The Brava publish that creates the PDF. Verified workflow: Publish to PDF, Export complete,
 * OK, then a GET of /BravaServer/publishtoformat/.../pdf. The create step is not a GET.
 * POST and its OPTIONS preflight on this path only. A deny-pattern match is never lifted.
 */
function isPgcBravaPublishWrite(method, url) {
  const m = String(method || "").toUpperCase();
  if (m !== "POST" && m !== "OPTIONS") return false;
  let u = null;
  try {
    u = new URL(String(url));
  } catch (_) {
    return false;
  }
  if (u.protocol !== "https:" || !isTenantHost(u.hostname)) return false;
  return /^\/BravaServer\/publishtoformat(\/|$)/i.test(u.pathname);
}

function liftPgcBravaPublishWrite(decision, method, url, mode) {
  if (!decision || decision.action === "continue" || decision.rule !== "method_dropped" || mode !== "deep") return decision;
  if (!isPgcBravaPublishWrite(method, url)) return decision;
  return { action: "continue", violation: false, sessionEnded: false, rule: "brava_publish" };
}

/**
 * The files tab opens a file by posting the viewer form. Exact page, document navigation only.
 * An xhr or fetch POST to the same page stays dropped. A deny-pattern match is never lifted.
 */
function isPgcViewerOpenWrite(method, url) {
  const m = String(method || "").toUpperCase();
  if (m !== "POST" && m !== "OPTIONS") return false;
  let u = null;
  try {
    u = new URL(String(url));
  } catch (_) {
    return false;
  }
  if (u.protocol !== "https:" || !isTenantHost(u.hostname)) return false;
  return /^\/ProjectDox\/ActiveXViewer\.aspx$/i.test(u.pathname);
}

function liftPgcViewerOpenWrite(decision, method, url, mode, resourceType) {
  if (!decision || decision.action === "continue" || decision.rule !== "method_dropped" || mode !== "deep") return decision;
  if (resourceType && resourceType !== "document") return decision;
  if (!isPgcViewerOpenWrite(method, url)) return decision;
  return { action: "continue", violation: false, sessionEnded: false, rule: "viewer_open" };
}

/**
 * The file viewer saves its own metadata before the Publish menu can open.
 * Aborting that save is what leaves every view-only file at publish_menu_not_opened.
 * Exact API path, script request only. The adapter never calls this. A deny-pattern match is never lifted.
 */
function isPgcViewerMetadataWrite(method, url) {
  const m = String(method || "").toUpperCase();
  if (m !== "POST" && m !== "OPTIONS") return false;
  let u = null;
  try {
    u = new URL(String(url));
  } catch (_) {
    return false;
  }
  if (u.protocol !== "https:" || !isTenantHost(u.hostname)) return false;
  return /^\/ProjectDoxWebAPI\/MetaData\/AddUpdateEntityMetadata$/i.test(u.pathname);
}

function liftPgcViewerMetadataWrite(decision, method, url, mode, resourceType) {
  if (!decision || decision.action === "continue" || decision.rule !== "method_dropped" || mode !== "deep") return decision;
  if (resourceType && !["xhr", "fetch", "other"].includes(resourceType)) return decision;
  if (!isPgcViewerMetadataWrite(method, url)) return decision;
  return { action: "continue", violation: false, sessionEnded: false, rule: "viewer_metadata" };
}

function liftPgcDeepWrite(decision, method, url, mode, resourceType) {
  const published = liftPgcBravaPublishWrite(decision, method, url, mode);
  if (published !== decision) return published;
  const opened = liftPgcViewerOpenWrite(decision, method, url, mode, resourceType);
  if (opened !== decision) return opened;
  return liftPgcViewerMetadataWrite(decision, method, url, mode, resourceType);
}
const hostOf = (url) => {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch (_) {
    return "";
  }
};

function scraper() {
  return require("../../../pgc-eplan-scraper");
}

/** Auth-phase verdict: a deny-pattern request to the ePlans host is never part of a login. */
function evaluatePgcAuthRequest(req) {
  let u = null;
  try {
    u = new URL(String(req.url));
  } catch (_) {
    return { allowed: false, rule: "url", reason: "unparseable URL" };
  }
  if (isTenantHost(u.hostname)) {
    const raw = `${u.pathname}${u.search}`;
    const denied = safety.DENY_PATTERNS.find((p) => p.test(raw) && !/SessionEnded/i.test(p.source));
    if (denied) return { allowed: false, rule: "deny_pattern", reason: `matches ${denied}` };
  }
  return { allowed: true, rule: "login_open", reason: "portal login and project SSO hop" };
}

/**
 * An empty project list is a portal-markup break only when rows were read and none carried a ProjectID.
 * A blank or still-loading grid is not ready. That case is retried instead of failing the job permanently.
 */
function emptyGridOutcome(collection) {
  const scanned = Number(collection && collection.rawRowsScanned) || 0;
  const skipped = Number(collection && collection.skippedNoProjectId) || 0;
  const valid = Number(collection && collection.validRowsWithProjectId) || 0;
  if (valid > 0) return "ready";
  if (scanned > 0 && skipped >= scanned) return "markup";
  return "not_ready";
}

/** Login page state from URL and visible text (text never logged). */
function classifyPgcPage({ url, text, hasPasswordField = false }) {
  const generic = dcLive.classifyLoginPage({ url: "about:blank", text, hasPasswordField: false });
  if (["mfa", "captcha", "locked", "bad_credentials"].includes(generic)) return generic;
  let u = null;
  try {
    u = new URL(String(url));
  } catch (_) {
    return "unknown";
  }
  if (dcLive.isDeadUrl(u.href) && !/\/Login\//i.test(u.pathname)) return "session_dead";
  if (isTenantHost(u.hostname) && !/\/Portal\/Login(\/|$)/i.test(u.pathname) && !hasPasswordField) return "authenticated";
  return hasPasswordField ? "login_form" : "unknown";
}

/**
 * @param {{
 *   launchContext: () => Promise<{ context: import('playwright').BrowserContext, close: () => Promise<void> }>,
 *   username: string, password: string, login: (page: import('playwright').Page, entryUrl: string) => Promise<unknown>,
 *   guard?: ReturnType<typeof safety.createRunGuard>, minIntervalMs?: number, env?: NodeJS.ProcessEnv,
 *   log?: (event: object) => void, mode?: "json"|"deep",
 * }} opts
 */
async function createPgcLiveTransport(opts) {
  const env = opts.env || process.env;
  if (env.PERMIT_SYNC_LIVE_PORTAL_APPROVED !== dcLive.LIVE_APPROVAL_VALUE) {
    throw new SafetyViolationError("live portal sessions are not approved (A-3)", { rule: "approval" });
  }
  if (!opts.username || !opts.password) throw new AuthError("credential is missing username or password");
  if (typeof opts.login !== "function") throw new AuthError("PGC transport needs the portal login");
  const mode = opts.mode || "json";
  const guard = opts.guard || safety.createRunGuard({ mode, tenant: PGC });
  if (guard.mode !== mode) throw new SafetyViolationError(`guard mode ${guard.mode} does not match transport mode ${mode}`, { rule: "mode" });
  if (safety.tenantFor(guard.tenant).key !== PGC.key) throw new SafetyViolationError("guard tenant is not PGC", { rule: "tenant" });
  const log = opts.log || (() => {});
  const throttle = dcLive.createThrottle(opts.minIntervalMs ?? 1500);
  const { context, close } = await opts.launchContext();
  const { withQuietConsole } = require("../../deep/runner");

  let phase = "auth";
  let violation = null;
  let sessionEnded = false;
  let sessionEndedAt = null;
  let sessionId = null;
  let apiPage = null;
  let dashboard = null;
  let discovered = null;
  let lastAbort = null;
  let filesPage = null;
  let filesFolderKey = "";
  const trail = [];

  const remember = (entry) => {
    trail.push(entry);
    if (trail.length > TRAIL_MAX) trail.shift();
  };
  const markSessionEnded = (method, url, extra) => {
    sessionEnded = true;
    if (!sessionEndedAt) sessionEndedAt = dcLive.requestPoint(method, url, { match: dcLive.deadUrlMatch(url), phase, ...extra });
  };

  await context.route("**/*", async (route) => {
    const req = route.request();
    const rawUrl = req.url();
    // javascript: viewFile() and blank popups must reach the browser. continue() on those URLs
    // navigates the new window to the site home and the file viewer never loads.
    if (/^(javascript:|about:blank|blob:|data:)/i.test(rawUrl)) {
      try {
        return await route.fallback();
      } catch (_) {
        return route.continue();
      }
    }
    const r = { method: req.method(), url: rawUrl, resourceType: req.resourceType() };
    if (phase === "auth") {
      const v = evaluatePgcAuthRequest(r);
      if (!v.allowed) {
        violation = violation || dcLive.describeViolation(v, r);
        return route.abort("blockedbyclient");
      }
      return route.continue();
    }
    const d = liftPgcDeepWrite(dcLive.routeReadRequest(r, guard), r.method, r.url, mode, r.resourceType);
    if (d.violation) violation = violation || dcLive.describeViolation(d, r);
    if (d.sessionEnded) markSessionEnded(r.method, r.url, { type: r.resourceType || null, via: "browser" });
    if (d.action !== "continue" && ["document", "xhr", "fetch", "other"].includes(r.resourceType)) {
      lastAbort = dcLive.requestPoint(r.method, r.url, { rule: d.rule, action: d.action });
    }
    if (
      (isTenantHost(hostOf(r.url)) && (["document", "xhr", "fetch", "other"].includes(r.resourceType) || d.action !== "continue"))
      || (!isTenantHost(hostOf(r.url)) && d.action !== "continue")
    ) {
      remember(dcLive.requestPoint(r.method, r.url, { type: r.resourceType || null, rule: d.rule, action: d.action }));
    }
    return d.action === "continue" ? route.continue() : route.abort("blockedbyclient");
  });

  function assertHealthy() {
    if (violation) throw new SafetyViolationError(dcLive.violationMessage(violation), violation);
    if (sessionEnded) throw new SessionEndedError(sessionEndedAt ? `portal session ended (${sessionEndedAt.match}: ${sessionEndedAt.method} ${sessionEndedAt.host}${sessionEndedAt.path})` : undefined);
  }

  const isOpen = (p) => Boolean(p) && !(typeof p.isClosed === "function" && p.isClosed());

  if (mode === "deep" && context.request) {
    const api = context.request;
    for (const m of ["get", "head", "post", "put", "patch", "delete", "fetch"]) {
      const orig = api[m];
      if (typeof orig !== "function") continue;
      api[m] = async (target, options = {}) => {
        const url = typeof target === "string" ? target : target && typeof target.url === "function" ? target.url() : String(target);
        const method = m === "fetch" ? String((options && options.method) || "GET").toUpperCase() : m.toUpperCase();
        if (isTenantHost(hostOf(url)) && dcLive.isDeadUrl(url)) markSessionEnded(method, url, { type: "api_request", via: "context_request" });
        const v = guard.checkRequest(method, url);
        if (!v.allowed) {
          violation = violation || dcLive.describeViolation(v, { method, url });
          throw new SafetyViolationError(dcLive.violationMessage(violation), violation);
        }
        return orig.call(api, target, options);
      };
    }
  }

  async function settle(page, ms = 1000) {
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(ms);
  }

  async function pageState(page) {
    const info = await page.evaluate(() => ({
      text: document.body ? document.body.innerText.slice(0, 4000) : "",
      hasPasswordField: Boolean(document.querySelector('input[type="password"]')),
    })).catch(() => ({ text: "", hasPasswordField: false }));
    return classifyPgcPage({ url: page.url(), ...info });
  }

  async function login() {
    const page = await context.newPage();
    dashboard = page;
    let failed = false;
    try {
      await opts.login(page, ENTRY_URL);
    } catch (_) {
      failed = true;
    }
    if (violation) assertHealthy();
    const state = await pageState(page);
    log({ code: "login_step", step: "pgc_login", state, at: dcLive.loginLocation(page.url()) });
    if (state === "mfa") throw new MfaRequiredError();
    if (state === "captcha") throw new CaptchaError();
    if (state === "bad_credentials" || state === "locked") throw new AuthError(`portal login refused (${state})`);
    if (state !== "authenticated") throw new AuthError(`portal login ${failed ? "failed" : "did not reach the dashboard"} at ${dcLive.loginLocation(page.url())} (state ${state})`);
    log({ code: "login_ok" });
    phase = "read";
  }

  async function getDashboard() {
    if (isOpen(dashboard) && /\/Portal\/Home\/Index/i.test(dashboard.url())) return dashboard;
    if (!isOpen(dashboard)) dashboard = await context.newPage();
    await dashboard.goto(DASHBOARD_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
    await settle(dashboard);
    assertHealthy();
    const state = await pageState(dashboard);
    if (state !== "authenticated") throw new SessionEndedError(`dashboard reopen landed on ${dcLive.loginLocation(dashboard.url())} (${state})`);
    log({ code: "dashboard_reopened" });
    return dashboard;
  }

  async function readDashboardProjects() {
    const dash = await getDashboard();
    const manual = scraper();
    return withQuietConsole(async () => {
      const pager = await manual.detectPaginationMode(dash);
      const collection = await manual.collectAllProjects(dash, {
        initialMode: pager.mode,
        viewAllVisible: pager.viewAllVisible,
      });
      return { rows: pgcNorm.rowsFromDashboard(collection && collection.projects), collection: collection || {} };
    });
  }

  /** All My Projects rows, via the manual grid walker. One task per project can list the project twice. */
  async function loadProjects() {
    if (discovered) return discovered;
    let result = await readDashboardProjects();
    if (!result.rows.length && emptyGridOutcome(result.collection) !== "markup") {
      log({
        code: "grid_empty",
        step: result.collection.loopExitReason || "first_read",
        scanned: result.collection.rawRowsScanned || 0,
        skipped: result.collection.skippedNoProjectId || 0,
      });
      if (isOpen(dashboard)) {
        await dashboard.goto(DASHBOARD_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
        await settle(dashboard, 3000);
        assertHealthy();
      }
      result = await readDashboardProjects();
    }
    if (!result.rows.length) {
      if (emptyGridOutcome(result.collection) === "markup") {
        throw new PortalChangedError("PGC project rows have no ProjectID");
      }
      throw new TransientError("PGC project grid was not ready");
    }
    discovered = result.rows;
    return discovered;
  }

  async function ensureApiSession() {
    if (sessionId !== null && isOpen(apiPage)) return;
    sessionId = null;
    apiPage = null;
    const rows = await loadProjects();
    const first = rows.find((r) => r.projectId && /^\d{1,12}$/.test(r.projectId));
    if (!first) throw new PortalChangedError("PGC project grid has no ProjectID");
    const dash = await getDashboard();
    const manual = scraper();
    phase = "auth";
    let opened;
    try {
      await throttle();
      opened = await withQuietConsole(() => manual.openProjectViaDashboardRow(dash, DASHBOARD_URL, first.projectId, { projectNumber: first.permit || "" }));
    } finally {
      phase = "read";
    }
    assertHealthy();
    if (!opened || !opened.ok) throw new PortalChangedError("project link did not open ProjectDox");
    const popup = opened.detailPage && isOpen(opened.detailPage) ? opened.detailPage : null;
    const page = popup || (isOpen(dash) ? dash : null);
    if (!page) throw new PortalChangedError("project open left no page");
    const deadline = Date.now() + 45000;
    let sid = null;
    while (Date.now() < deadline) {
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      if (dcLive.isDeadUrl(page.url())) throw new SessionEndedError("project open reached a dead session page");
      sid = await page.evaluate(() => (window.Globals && window.Globals.Session && window.Globals.Session.SessionID) || null).catch(() => null);
      if (sid || /ProjectID=/i.test(page.url())) break;
      await page.waitForTimeout(500);
    }
    if (!sid && !/ProjectID=/i.test(page.url())) throw new PortalChangedError(`project open did not reach a project page (at ${dcLive.loginLocation(page.url())})`);
    sessionId = sid || "";
    apiPage = page;
    log({ code: "api_session_ok" });
  }

  async function pageGet(route, params, accept) {
    assertHealthy();
    await ensureApiSession();
    const url = buildTenantUrl(PGC, route, params);
    const v = guard.checkRequest("GET", url);
    if (!v.allowed) throw new SafetyViolationError(`blocked ${route}: ${v.reason}`, v);
    await throttle();
    let res;
    try {
      res = await apiPage.evaluate(
        async ({ url: target, sid, accept: acceptType }) => {
          const headers = { Accept: acceptType, "X-Requested-With": "XMLHttpRequest" };
          if (sid) headers.Sessionid = sid;
          const r = await fetch(target, { method: "GET", credentials: "include", cache: "no-store", headers });
          return { status: r.status, contentType: r.headers.get("content-type") || "", retryAfter: r.headers.get("retry-after") || "", finalUrl: r.url || "", text: await r.text() };
        },
        { url, sid: sessionId, accept },
      );
    } catch (e) {
      assertHealthy();
      throw new TransientError(`${route} request failed in the page (${String((e && e.name) || "error")})`);
    }
    assertHealthy();
    if (res.finalUrl && dcLive.isDeadUrl(res.finalUrl)) throw new SessionEndedError(`${route} ended on a session page`);
    const err = dcLive.errorForStatus(res.status, { "retry-after": res.retryAfter }, "");
    if (err) {
      err.message = `${err.message} (${route})`;
      throw err;
    }
    return res;
  }

  async function getJson(route, params) {
    const res = await pageGet(route, params, "application/json, text/plain, */*");
    if (!/json/i.test(res.contentType)) throw new PortalChangedError(`${route} did not return JSON`);
    try {
      return JSON.parse(res.text);
    } catch (_) {
      throw new PortalChangedError(`${route} returned unparseable JSON`);
    }
  }

  async function fetchPartial(route, params) {
    const res = await pageGet(route, params, "text/html, */*");
    if (!/html/i.test(res.contentType) && !/<html/i.test(res.text || "")) throw new PortalChangedError(`${route} did not return HTML`);
    return res.text;
  }

  function requireDeep(what) {
    if (mode !== "deep") throw new SafetyViolationError(`${what} is a deep-mode read`, { rule: "mode" });
  }

  async function retrieve(fileId, rendition, maxBytes) {
    const url = `${PGC.apiOrigin}${PGC.apiBasePath}/File/RetrieveFile?${rendition ? "convertToPDF=true&inline=true&blackCADBackground=false" : "inline=true"}&fileID=${encodeURIComponent(String(fileId))}`;
    const v = guard.checkRequest("GET", url);
    if (!v.allowed) throw new SafetyViolationError(`blocked RetrieveFile: ${v.reason}`, v);
    await throttle();
    let res;
    try {
      res = await apiPage.evaluate(pageRetrieveFile, { target: url, sid: sessionId, max: maxBytes });
    } catch (e) {
      assertHealthy();
      throw new TransientError(`RetrieveFile request failed in the page (${String((e && e.name) || "error")})`);
    }
    assertHealthy();
    if (res.finalUrl && dcLive.isDeadUrl(res.finalUrl)) {
      markSessionEnded("GET", res.finalUrl, { type: "fetch", via: "retrieve_file" });
      assertHealthy();
    }
    if (res.status === 401 || res.status === 403) throw new PortalChangedError(`portal_refused_${res.status} (RetrieveFile)`);
    const err = dcLive.errorForStatus(res.status, { "retry-after": res.retryAfter }, "");
    if (err) {
      err.message = `${err.message} (RetrieveFile)`;
      throw err;
    }
    if (res.declared !== null && res.declared > maxBytes) throw new PortalChangedError(`file is ${res.declared} bytes, over the per-file limit`);
    if (res.b64 === null) throw new PortalChangedError(`file is ${res.size} bytes, over the per-file limit`);
    return { buf: Buffer.from(res.b64, "base64"), url, contentType: res.contentType };
  }

  function fatalFileError(err) {
    return err instanceof SafetyViolationError || err instanceof SessionEndedError || err instanceof RateLimitedError;
  }

  function viewerKind(page) {
    const manual = scraper();
    let kind = "blank";
    try { kind = manual.classifyPgcViewerLocation(page.url()); } catch (_) {}
    if (kind === "viewer") return kind;
    try {
      for (const frame of page.frames()) {
        if (manual.classifyPgcViewerLocation(frame.url()) === "viewer") return "viewer";
      }
    } catch (_) {}
    return kind;
  }

  /**
   * The files-tab view link often opens a window on the site home page first. Keep that window.
   * If it does not reach the file viewer on its own, open the canonical viewer URL in it.
   * The project files tab is left where it is. Accept, Open and Logout are not clicked.
   */
  async function settleViewer(candidate, viewerUrl, manual) {
    const deadline = Date.now() + 12000;
    let page = candidate;
    while (page && Date.now() < deadline) {
      assertHealthy();
      if (viewerKind(page) === "viewer") return page;
      await page.waitForTimeout(400).catch(() => {});
    }
    const landOn = page && viewerKind(page) !== "project" ? page : await context.newPage();
    await landOn.goto(viewerUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    assertHealthy();
    if (dcLive.isDeadUrl(landOn.url())) throw new SessionEndedError("file viewer reached a dead session page");
    const modal = await withQuietConsole(() => manual.handlePgcTaskAssignmentModal(landOn, {}));
    if (modal && modal.error) throw new PortalChangedError(String(modal.error).slice(0, 80));
    return landOn;
  }

  function blockedNote() {
    if (!lastAbort) return "";
    const method = String(lastAbort.method || "GET").slice(0, 8);
    const path = String(lastAbort.path || "/").split("?")[0].slice(0, 48);
    return ` blocked ${method} ${path}`.slice(0, 70);
  }

  /**
   * Prince George's File/RetrieveFile answers 404. The manual scraper reads the bytes from
   * ActiveXViewer (View Only if a task dialog appears, then the viewer document). That page is a GET.
   * Accept, Open and Logout are not clicked.
   */
  async function fetchFromViewer(fileId, maxBytes, locate = {}) {
    const manual = scraper();
    const url = manual.buildPgcActiveXViewerFileUrl(fileId);
    if (!url) throw new PortalChangedError("viewer_file_id");
    const v = guard.checkRequest("GET", url);
    if (!v.allowed) throw new SafetyViolationError(`blocked file viewer: ${v.reason}`, v);
    const filesUrl = locate.projectId ? manual.buildPgcTabUrl(locate.projectId, "filesTab") : "";
    if (filesUrl) {
      const fv = guard.checkRequest("GET", filesUrl);
      if (!fv.allowed) throw new SafetyViolationError(`blocked files tab: ${fv.reason}`, fv);
    }
    await throttle();
    lastAbort = null;
    const reuseFiles = Boolean(filesUrl && locate.folderId);
    const folderKey = `${locate.projectId || ""}:${locate.folderId || ""}`;
    const filesTabOpen = (p) => {
      if (!p || (typeof p.isClosed === "function" && p.isClosed())) return false;
      try { return /filesTab/i.test(String(p.url())); } catch (_) { return false; }
    };
    let page = null;
    const responseRecords = [];
    const onResponse = (res) => {
      try {
        const headers = res.headers();
        responseRecords.push({
          url: res.url(),
          status: res.status(),
          contentType: headers["content-type"] || "",
          contentDisposition: headers["content-disposition"] || "",
        });
      } catch (_) {}
    };
    context.on("response", onResponse);
    try {
      if (reuseFiles && filesTabOpen(filesPage) && filesFolderKey === folderKey) {
        page = filesPage;
      } else if (reuseFiles) {
        if (!filesTabOpen(filesPage)) {
          filesPage = await context.newPage();
          filesFolderKey = "";
        }
        page = filesPage;
        await page.goto(filesUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
        filesFolderKey = folderKey;
      } else {
        page = await context.newPage();
      }
      let viewerPage = null;
      if (reuseFiles) {
        assertHealthy();
        if (dcLive.isDeadUrl(page.url())) throw new SessionEndedError("files tab reached a dead session page");
        const opened = await withQuietConsole(() => manual.openPgcFileViewerFromFilesTab(page, {
          projectId: String(locate.projectId),
          folderId: String(locate.folderId),
          folderName: locate.folderName || "",
          parentFolder: locate.parentFolder || "",
          fileId: String(fileId),
          name: locate.fileName || "",
        }));
        if (opened && opened.error) {
          throw new PortalChangedError(String(opened.error).replace(/https?:\/\/\S+/g, "").slice(0, 80));
        }
        const candidate = opened && opened.viewerPage;
        if (candidate && viewerKind(candidate) === "viewer" && !opened.shell) viewerPage = candidate;
        else viewerPage = await settleViewer(candidate, url, manual);
      } else {
        viewerPage = await settleViewer(null, url, manual);
      }
      assertHealthy();
      const cap = await withQuietConsole(() => manual.capturePgcViewerDocument(viewerPage, { fileId: String(fileId), name: locate.fileName || "" }, { responseRecords }));
      assertHealthy();
      const buf = cap && cap.buffer;
      if (!buf || !buf.length || (cap && cap.error)) {
        throw new PortalChangedError(`${String((cap && (cap.publishFlowError || cap.error)) || "viewer_no_file_bytes").replace(/https?:\/\/\S+/g, "").slice(0, 60)}${blockedNote()}`.slice(0, 80));
      }
      if (buf.length > maxBytes) throw new PortalChangedError(`file is ${buf.length} bytes, over the per-file limit`);
      return { buf, url: cap.url || url, contentType: cap.contentType || "" };
    } finally {
      context.off("response", onResponse);
      if (filesPage && !filesTabOpen(filesPage)) {
        await filesPage.close().catch(() => {});
        filesPage = null;
        filesFolderKey = "";
      }
      for (const p of context.pages()) {
        if (p === dashboard || p === apiPage || p === filesPage) continue;
        await p.close().catch(() => {});
      }
    }
  }

  async function fetchFile(fileId, { viewerOnly = false, preferOriginal = true, maxBytes = 200 * 1024 * 1024, projectId = "", folderId = "", folderName = "", parentFolder = "", fileName = "" } = {}) {
    requireDeep("file body");
    assertHealthy();
    await ensureApiSession();
    try {
      if (viewerOnly || !preferOriginal) return await retrieve(fileId, true, maxBytes);
      try {
        return await retrieve(fileId, false, maxBytes);
      } catch (err) {
        if (fatalFileError(err)) throw err;
        return await retrieve(fileId, true, maxBytes);
      }
    } catch (err) {
      if (fatalFileError(err)) throw err;
      if (!/404/.test(String(err && err.message))) throw err;
      return fetchFromViewer(fileId, maxBytes, { projectId, folderId, folderName, parentFolder, fileName });
    }
  }

  /** Visible SSRS parameter form. A rendered report does not show a View Report button. */
  async function reportParameterSnapshot(page) {
    return page.evaluate(() => {
      const textOf = (el) => String((el && (el.innerText || el.textContent || el.value)) || "").replace(/\s+/g, " ").trim();
      const visible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const box = el.getClientRects();
        return box.length > 0 && box[0].width > 0 && box[0].height > 0;
      };
      const viewReport = [...document.querySelectorAll("button, input, a")].some((el) => visible(el) && /^view report$/i.test(textOf(el)));
      if (!viewReport) return { viewReport: false, fields: [] };
      const fields = [];
      for (const input of document.querySelectorAll("input, select, textarea")) {
        const type = String(input.type || "").toLowerCase();
        if (type === "hidden" || type === "button" || type === "submit" || type === "image") continue;
        if (!visible(input) && !input.disabled) continue;
        let label = "";
        if (input.id) {
          const lab = document.querySelector(`label[for="${window.CSS && CSS.escape ? CSS.escape(input.id) : input.id}"]`);
          if (lab) label = textOf(lab);
        }
        if (!label) {
          const cell = input.closest("td, th, div");
          const prev = cell && cell.previousElementSibling;
          label = prev ? textOf(prev) : "";
        }
        let empty = true;
        if (input.tagName === "SELECT") {
          const opt = input.options && input.selectedIndex >= 0 ? input.options[input.selectedIndex] : null;
          const value = String((opt && (opt.value || opt.text)) || "").trim();
          empty = !value || /select a value/i.test(value);
        } else {
          empty = !String(input.value || "").trim();
        }
        fields.push({ label: label.slice(0, 60), empty, disabled: Boolean(input.disabled) });
      }
      return { viewReport: true, fields };
    }).catch(() => ({ viewReport: false, fields: [] }));
  }

  async function readProjectTab(projectId, tabName, read) {
    assertHealthy();
    await ensureApiSession();
    const manual = scraper();
    const page = await context.newPage();
    try {
      const nav = await manual.gotoPgcProjectTab(page, String(projectId), tabName);
      assertHealthy();
      if (dcLive.isDeadUrl(page.url())) throw new SessionEndedError(`${tabName} reached a dead session page`);
      if (!nav.ok) throw new PortalChangedError(((nav.errors || []).join("; ") || `${tabName} not ready`).slice(0, 180));
      return await read(manual, page);
    } finally {
      await page.close().catch(() => {});
    }
  }

  /** One SSRS export through the viewer control. Null on success, else a short reason. */
  async function viewerExport(page, handle, fmt, dest, manual) {
    const download = page.waitForEvent("download", { timeout: 120000 });
    download.catch(() => {});
    try {
      await handle.frame.evaluate(({ id, f }) => {
        const rv = window.$find && window.$find(id);
        if (!rv || typeof rv.exportReport !== "function") throw new Error("export_control_missing");
        rv.exportReport(f);
      }, { id: handle.clientId, f: fmt });
    } catch (e) {
      if (/export_control_missing/.test(String(e && e.message))) return "export_control_missing";
      return "export_call_failed";
    }
    let d;
    try {
      d = await download;
    } catch (_) {
      return "no_download_event";
    }
    try {
      await d.saveAs(dest);
    } catch (_) {
      return "download_save_failed";
    }
    const check = await manual.pgcValidateReportExportFile(dest, fmt);
    return check.ok ? null : String(check.error || "invalid_export").slice(0, 60);
  }

  async function exportReport({ url, dir, formats = ["EXCELOPENXML", "PDF"] }) {
    requireDeep("report export");
    assertHealthy();
    await ensureApiSession();
    const v = guard.checkRequest("GET", url);
    if (!v.allowed) throw new SafetyViolationError(`blocked report viewer: ${v.reason}`, v);
    const manual = scraper();
    await throttle();
    const page = await context.newPage();
    const out = { excelPath: null, pdfPath: null, text: "", pages: null, error: null, method: "viewer_export" };
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
      assertHealthy();
      if (dcLive.isDeadUrl(page.url())) throw new SessionEndedError("report viewer reached a dead session page");
      const parameterReason = pgcNorm.reportParameterReason(await reportParameterSnapshot(page));
      if (parameterReason) {
        out.error = parameterReason;
        return out;
      }
      const handle = await manual.waitForPgcReportViewerHandle(page, 45000);
      assertHealthy();
      if (!handle) {
        out.error = "viewer_not_ready";
        return out;
      }
      const meta = await handle.frame.evaluate(() => {
        const body = document.body ? document.body.innerText : "";
        const m = body.match(/\b1\s+of\s+(\d{1,4})\b/);
        return { text: body.slice(0, 20000), pages: m ? Number(m[1]) : null };
      }).catch(() => ({ text: "", pages: null }));
      out.text = meta.text;
      out.pages = meta.pages;
      const errors = [];
      for (const fmt of formats) {
        const dest = path.join(dir, fmt === "PDF" ? "report.pdf" : "report.xlsx");
        const err = await viewerExport(page, handle, fmt, dest, manual);
        assertHealthy();
        if (err) errors.push(`${fmt}: ${err}`);
        else out[fmt === "PDF" ? "pdfPath" : "excelPath"] = dest;
      }
      if (errors.length) out.error = errors.join("; ");
      return out;
    } finally {
      await page.close().catch(() => {});
    }
  }

  await login();
  assertHealthy();

  return {
    guard,
    mode,
    tenant: PGC,
    context,
    assertHealthy,
    diagnostics() {
      return { sessionEndedAt, trail: trail.slice() };
    },
    dashboardPage: getDashboard,
    adoptDashboard(page) {
      if (isOpen(page)) dashboard = page;
    },
    ownsPage(page) {
      return Boolean(page) && (page === dashboard || page === apiPage);
    },
    async withAuthPhase(fn) {
      const prev = phase;
      phase = "auth";
      try {
        return await fn();
      } finally {
        phase = prev;
        assertHealthy();
      }
    },
    async listDashboardPage(n) {
      const rows = await loadProjects();
      const pageSize = rows.length;
      if (Number(n) !== 1) return { rows: [], totalRecords: rows.length, pageSize };
      return { rows, totalRecords: rows.length, pageSize };
    },
    getJson,
    async getCorrectionsRows(projectId, wflowInstanceId) {
      if (!wflowInstanceId) return null;
      const data = await getJson("project_corrections_json", { wflowInstanceID: wflowInstanceId, projectID: projectId });
      const rows = pgcNorm.correctionRowsFromJson(data);
      return rows && rows.length ? rows : null;
    },
    async getReviewCommentsReport(projectId, wflowInstanceId) {
      const html = await fetchPartial("review_comments_report", { ProjectID: projectId, WFlowInstanceID: wflowInstanceId, Timezone: "" });
      const parsed = await (await getDashboard()).evaluate(extractReviewCommentsReport, html);
      if (!parsed) throw new PortalChangedError("report page has no Review Comments table");
      if (parsed.totalPages !== 1) throw new PortalChangedError(`report has ${parsed.totalPages ?? "unknown"} pages`);
      return parsed.rows;
    },
    async readProjectStatus(projectId) {
      return readProjectTab(projectId, "projectStatusTab", async (manual, page) => {
        const raw = pgcNorm.statusPayloadFromTab(await manual.extractStatusTabData(page));
        if (!raw.ProjectStatus) throw new PortalChangedError("status tab has no Status value");
        return raw;
      });
    },
    async readProjectTasks(projectId) {
      return readProjectTab(projectId, "tasksTab", async (manual, page) => {
        const rows = pgcNorm.taskRecordsFromTab(await manual.extractTasksTabData(page));
        if (!rows.length) throw new PortalChangedError("tasks tab has no task rows");
        return rows;
      });
    },
    async getProjectInfo(projectId) {
      const html = await fetchPartial("project_info", { ProjectID: projectId });
      const parsed = await apiPage.evaluate(extractProjectInfoFields, html);
      if (!parsed) throw new PortalChangedError("Info partial has no project info container");
      return parsed.values;
    },
    async listReports(projectId) {
      const list = await getJson("report_list", { projectId });
      if (!Array.isArray(list)) throw new PortalChangedError("report list is not an array");
      return pgcNorm.reportListItems(list);
    },
    fetchFile,
    exportReport,
    async close() {
      sessionId = null;
      apiPage = null;
      await close();
    },
  };
}

module.exports = {
  DASHBOARD_URL,
  ENTRY_URL,
  createPgcLiveTransport,
  evaluatePgcAuthRequest,
  classifyPgcPage,
  emptyGridOutcome,
  isPgcBravaPublishWrite,
  liftPgcBravaPublishWrite,
  isPgcViewerOpenWrite,
  liftPgcViewerOpenWrite,
  isPgcViewerMetadataWrite,
  liftPgcViewerMetadataWrite,
  liftPgcDeepWrite,
};
