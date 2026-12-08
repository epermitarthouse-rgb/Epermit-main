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

function arlingtonPlatformToken(platform = process.platform) {
  if (platform === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
  if (platform === "win32") return "Windows NT 10.0; Win64; x64";
  return "X11; Linux x86_64";
}

function arlingtonUserAgent(browserVersion, { platform = process.platform } = {}) {
  const raw = String(browserVersion || "").trim();
  if (/HeadlessChrome/i.test(raw)) {
    return raw.replace(/HeadlessChrome/gi, "Chrome");
  }
  const match = /^(\d+)/.exec(raw);
  const major = match ? match[1] : DEFAULT_CHROMIUM_MAJOR;
  return `Mozilla/5.0 (${arlingtonPlatformToken(platform)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * Arlington-only Playwright browser context options.
 * Realistic context is enabled by default for Arlington (and can be opted out with
 * PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT=0 when no proxy is configured).
 */
function arlingtonContextOptions({ env = process.env, browserVersion = "", platform = process.platform, log = () => {} } = {}) {
  const parsed = parseArlingtonProxy(env && env.PERMIT_SYNC_ARLINGTON_PROXY_URL);
  const flag = String((env && env.PERMIT_SYNC_ARLINGTON_REALISTIC_CONTEXT) || "").trim().toLowerCase();
  const realistic = Boolean(parsed) || (flag !== "0" && flag !== "false");
  if (!parsed && !realistic) return {};

  const options = {
    userAgent: arlingtonUserAgent(browserVersion, { platform }),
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

/** Hides navigator.webdriver on Arlington browser contexts so Cloudflare JS challenges can complete. */
async function applyArlingtonStealth(context) {
  if (!context || typeof context.addInitScript !== "function") return;
  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, "webdriver", {
        get: () => undefined,
        configurable: true,
      });
    } catch (_) { /* ignore */ }
  });
}

module.exports = { parseArlingtonProxy, arlingtonPlatformToken, arlingtonUserAgent, arlingtonContextOptions, applyArlingtonStealth };
