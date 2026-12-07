"use strict";

/**
 * Spacing for Arlington Accela navigations.
 * The wait is the same rule DC, Montgomery, and PGC use in createThrottle:
 * the next portal action starts only after the current gap has elapsed.
 * A slow action widens the next gap. A rate-limit hold rejects the next
 * action so the session does not send another request.
 */

const { RateLimitedError } = require("../../core/errors");

function createAdaptivePace({
  minIntervalMs = 1500,
  maxIntervalMs = 20000,
  slowMs = 12000,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const min = Math.max(0, Number(minIntervalMs) || 0);
  const max = Math.max(min, Number(maxIntervalMs) || min);
  const slow = Math.max(1, Number(slowMs) || 12000);
  let last = -Infinity;
  let interval = min;
  let held = null;

  function slowDown() {
    interval = Math.min(max, Math.max(interval * 2, min * 2));
  }

  return {
    interval: () => interval,
    hold(err) { held = err; },
    held: () => held,
    slowDown,
    note(elapsedMs) {
      if (elapsedMs >= slow) slowDown();
      else interval = Math.max(min, Math.floor(interval * 0.85));
    },
    async wait() {
      if (held) throw held;
      const delay = last + interval - now();
      if (delay > 0) await sleep(delay);
      last = now();
    },
  };
}

/** The challenge phrase found in a title or body (lower case), or null. */
function challengeMatch(value) {
  const text = Buffer.isBuffer(value) ? value.toString("utf8", 0, 512) : String(value || "");
  const hit = /just a moment|attention required|cloudflare|rate limited|error 1015|sorry, you have been blocked|you are being rate limited/i.exec(text);
  return hit ? hit[0].toLowerCase() : null;
}

function challengeText(value) {
  return challengeMatch(value) !== null;
}

/**
 * A document 429 from Accela or ePlan stops the session.
 * Other hosts, including the Cloudflare beacon, are not treated as a portal 429.
 * @returns {RateLimitedError|null}
 */
function limitFromStatus({ status, resourceType, retryAfter, url } = {}) {
  if (resourceType && resourceType !== "document") return null;
  if (status !== 429) return null;
  let host = "";
  try { host = new URL(String(url || "")).hostname.toLowerCase(); } catch (_) { return null; }
  if (host !== "aca-prod.accela.com" && host !== "prd-ermsaccela-az.arlingtonva.us") return null;
  const ra = Number.parseInt(String(retryAfter || ""), 10);
  return new RateLimitedError("portal rate limited the session", Number.isFinite(ra) && ra > 0 ? ra : 1800);
}

module.exports = { createAdaptivePace, challengeText, challengeMatch, limitFromStatus };
