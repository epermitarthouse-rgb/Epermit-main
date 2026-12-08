"use strict";

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const DEFAULT_CHROMIUM_MAJOR = "131";

/**
 * Parses PERMIT_SYNC_ARLINGTON_PROXY_URL into Playwright's proxy object and a
 * credential-free host:port string for diagnostics. Never includes credentials
 * in thrown errors or returned diagnostic strings.
 */
function parseArlingtonProxy(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  let u;
  try {
    u = new URL(value);
  } catch (_) {
    throw new Error("PERMIT_SYNC_ARLINGTON_PROXY_URL is not a valid proxy URL");
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol) || !u.hostname) {
    throw new Error("PERMIT_SYNC_ARLINGTON_PROXY_URL must use http, https, or socks5 with a host");
  }
  const proxy = { server: `${u.protocol}//${u.host}` };
  if (u.username) proxy.username = decodeURIComponent(u.username);
  if (u.password) proxy.password = decodeURIComponent(u.password);
  return { proxy, redacted: u.host };
}

function arlingtonUserAgent(browserVersion) {
  const match = /^(\d+)/.exec(String(browserVersion || "").trim());
  const major = match ? match[1] : DEFAULT_CHROMIUM_MAJOR;
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * Arlington-only Playwright browser context options.
 * When neither PERMIT_SYNC_ARLINGTON_PROXY_URL nor PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT=1
 * is set, returns {} so behavior is identical to the default worker context.
 */
function arlingtonContextOptions({ env = process.env, browserVersion = "", log = () => {} } = {}) {
  const parsed = parseArlingtonProxy(env && env.PERMIT_SYNC_ARLINGTON_PROXY_URL);
  const flag = String((env && env.PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT) || "").trim().toLowerCase();
  const realistic = Boolean(parsed) || flag === "1" || flag === "true";
  if (!parsed && !realistic) return {};

  const options = {
    userAgent: arlingtonUserAgent(browserVersion),
    locale: "en-US",
    timezoneId: "America/New_York",
    viewport: { width: 1366, height: 768 },
  };
  if (parsed) options.proxy = parsed.proxy;

  log({
    code: "arlington_context",
    step: parsed ? `proxy=${parsed.redacted}` : "direct",
    state: "realistic",
  });
  return options;
}

module.exports = { parseArlingtonProxy, arlingtonUserAgent, arlingtonContextOptions };
