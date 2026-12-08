"use strict";

/**
 * Read-only request policy for Arlington Accela and the ePlan iframe.
 * Navigation POSTs are how Accela changes pages. Mutating actions are refused by the event target
 * and by the URL. ePlan file bytes are only the two prepare calls plus DocumentStream.
 */

const ACCELA_HOST = "aca-prod.accela.com";
const EPLAN_HOST = "prd-ermsaccela-az.arlingtonva.us";

const DENIED_URL = /\/(?:logout|signout|queryproject)(?:\/|$|\.)|downloadselected|resumeapplication/i;
const DENIED_EVENT = /btnStatus|btnRenewal|btnAddCollection|btnExport|Amendment|Upload|Delete|Browse|EditNames|SignOut|Logout|Resume|Schedule|QueryProject|DownloadSelected|btnComplete|btnAssign|btnSave/i;

const EPLAN_PREPARE = /\/PlanReviewIntegrated\/Plan\/(?:Invoke|Poll)DownloadDocument\/?$/i;
const EPLAN_STREAM = /\/PlanReviewIntegrated\/Plan\/DocumentStream\/?$/i;

function eventTarget(body) {
  const m = /(?:^|&)__EVENTTARGET=([^&]*)/.exec(String(body || ""));
  if (!m) return "";
  try {
    return decodeURIComponent(m[1].replace(/\+/g, " "));
  } catch (_) {
    return m[1];
  }
}

function allow(rule) {
  return { allowed: true, rule };
}

function deny(rule) {
  return { allowed: false, rule };
}

/**
 * @param {{ method?: string, url: string, body?: string }} req
 * @returns {{ allowed: boolean, rule: string }}
 */
function decideRequest(req) {
  const method = String((req && req.method) || "GET").toUpperCase();
  const raw = String((req && req.url) || "");
  if (raw.startsWith("data:") || raw.startsWith("blob:") || raw.startsWith("about:")) return allow("local");
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    return deny("bad_url");
  }
  if (DENIED_URL.test(url.pathname + url.search)) return deny("denied_url");
  const host = url.hostname.toLowerCase();
  const target = eventTarget(req && req.body);

  if (host === ACCELA_HOST) {
    if (method === "GET") return allow("accela_get");
    if (method !== "POST") return deny("accela_method");
    if (/^\/cdn-cgi\//i.test(url.pathname)) return allow("cloudflare_challenge");
    if (!/\/ARLINGTONCO(\/|$)/i.test(url.pathname)) return deny("accela_post_path");
    if (target && DENIED_EVENT.test(target)) return deny("accela_event");
    return allow("accela_post");
  }

  if (host === EPLAN_HOST) {
    if (method === "GET") {
      if (EPLAN_STREAM.test(url.pathname) && url.search) return deny("stream_query");
      return allow("eplan_get");
    }
    if (method === "POST" && EPLAN_PREPARE.test(url.pathname)) return allow("eplan_prepare");
    return deny("eplan_write");
  }

  // Accela and ePlan load Cloudflare's challenge and beacon scripts. Aborting them makes the
  // page retry in a loop, which is what tripped the rate limit. These hosts cannot change a permit.
  if (method === "GET" && /(?:^|\.)(?:cloudflare\.com|cloudflareinsights\.com)$/i.test(host)) return allow("cloudflare_get");
  if (method === "POST" && host === "challenges.cloudflare.com") return allow("cloudflare_challenge");
  if (method === "POST" && host === "performance.radar.cloudflare.com") return allow("cloudflare_beacon");

  return deny("host");
}

module.exports = { decideRequest, eventTarget, ACCELA_HOST, EPLAN_HOST };
