"use strict";

/**
 * Discovery already stored on a job is reused. My Records is not opened again
 * unless that discovery is missing or was incomplete.
 * A cooldown timestamp refuses a new browser session until it has passed.
 * Each Cloudflare challenge in a row lengthens the next cooldown (2 h, 4 h, then 8 h).
 */

function recordsNavigation({ url, moduleOpen } = {}) {
  const onRecords = /MyRecordsCap\.aspx/i.test(String(url || ""));
  if (moduleOpen && onRecords) return "ready";
  if (onRecords) return "expand";
  return "reload";
}

function discoveryFromCheckpoint(checkpoint) {
  if (!checkpoint || checkpoint.discovery_complete !== true) return null;
  const rows = checkpoint.discovered;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const records = [];
  for (const row of rows) {
    if (!row || !row.portal_record_id) return null;
    const fields = row.fields && typeof row.fields === "object" ? row.fields : {};
    records.push({ portal_record_id: String(row.portal_record_id), fields });
  }
  const expected = Number.isInteger(checkpoint.expected_total) ? checkpoint.expected_total : records.length;
  return { records, expectedTotal: expected, complete: true, skipped: [], reused: true };
}

function cooldownRemaining(checkpoint, now = Date.now()) {
  const until = checkpoint && checkpoint.portal_cooldown_until;
  if (!until) return 0;
  const t = Date.parse(until);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, t - now);
}

/**
 * Checkpoint for a follow-up job. Discovery is copied. The previous done list
 * is copied only when keepDone is set, because a finished run marked permits
 * done even when a section failed. redo ids are removed from that done list
 * so those permits are read again.
 */
function resumePlan(prior, { keepDone = false, redo = [] } = {}) {
  const discovery = discoveryFromCheckpoint(prior);
  if (!discovery) return null;
  const redoIds = new Set((redo || []).map(String));
  const done = keepDone && Array.isArray(prior.done)
    ? prior.done.map(String).filter((id) => !redoIds.has(id))
    : [];
  return {
    discovered: discovery.records.map((row) => ({ portal_record_id: row.portal_record_id, fields: row.fields })),
    expected_total: discovery.expectedTotal,
    discovery_complete: true,
    done,
    failed: {},
    portal_cooldown_until: prior.portal_cooldown_until || null,
    reused_discovery: true,
  };
}

/**
 * When a job lists My Records itself and when it reuses the saved inventory.
 *
 *  - A checkpoint that already carries an inventory is a targeted retry or an interrupted job being resumed:
 *    it keeps that inventory and never lists again.
 *  - A scheduled job, and a manual job with no permit scope (Refresh all, Sync now, a retry of a full run),
 *    lists Building and Zoning first so new permits are found before the incremental pass.
 *  - A manual job scoped to specific permits (a single-permit refresh) reads only those and reuses the inventory.
 *  - A job with no trigger keeps the older reuse behavior.
 * `force` (PERMIT_SYNC_ARLINGTON_FORCE_DISCOVERY) lists for any job that has no inventory of its own.
 */
function discoveryPlan(job, { force = false } = {}) {
  const checkpoint = job && job.checkpoint;
  if (checkpoint && Array.isArray(checkpoint.discovered) && checkpoint.discovered.length > 0) {
    return { discover: false, reason: "checkpoint_inventory" };
  }
  if (force) return { discover: true, reason: "forced" };
  const trigger = String((job && job.trigger) || "");
  const scope = job && job.options && Array.isArray(job.options.only_portal_record_ids) ? job.options.only_portal_record_ids : null;
  if (trigger === "scheduled") return { discover: true, reason: "scheduled" };
  if (trigger === "manual") {
    return scope && scope.length > 0 ? { discover: false, reason: "targeted_refresh" } : { discover: true, reason: "refresh_all" };
  }
  return { discover: false, reason: "no_trigger" };
}

/**
 * Portal record ids this credential currently holds as live permits (linked and seen, not removed).
 * A fresh listing that does not contain one of them is never trusted to remove it.
 */
async function loadKnownPermitIds(supabase, credentialId, adapterKey = "arlington-accela") {
  if (!supabase || !credentialId || typeof supabase.from !== "function") throw new Error("no database client for the stored permit ids");
  const permitIds = [];
  for (let from = 0; ; from += 1000) {
    const res = await supabase.from("permit_source_links").select("permit_id").eq("credential_id", credentialId).is("unseen_since", null).range(from, from + 999);
    if (!res || res.error) throw new Error("permit_source_links read failed");
    const rows = Array.isArray(res.data) ? res.data : [];
    for (const row of rows) if (row && row.permit_id) permitIds.push(row.permit_id);
    if (rows.length < 1000) break;
  }
  const ids = new Set();
  for (let i = 0; i < permitIds.length; i += 100) {
    const res = await supabase.from("permits").select("portal_record_id").in("id", permitIds.slice(i, i + 100)).eq("adapter_key", adapterKey).is("removed_from_portal_at", null);
    if (!res || res.error) throw new Error("permits read failed");
    for (const row of Array.isArray(res.data) ? res.data : []) if (row && row.portal_record_id) ids.add(String(row.portal_record_id));
  }
  return ids;
}

async function loadPriorCheckpoint(supabase, credentialId) {
  if (!supabase || !credentialId || typeof supabase.from !== "function") return null;
  try {
    let query = supabase.from("permit_sync_jobs").select("checkpoint, updated_at").eq("credential_id", credentialId);
    if (query && typeof query.order === "function") query = query.order("updated_at", { ascending: false });
    if (query && typeof query.limit === "function") query = query.limit(8);
    const res = await query;
    const rows = res && Array.isArray(res.data) ? res.data : [];
    for (const row of rows) {
      if (discoveryFromCheckpoint(row && row.checkpoint)) return row.checkpoint;
    }
    return null;
  } catch (_) {
    return null;
  }
}

/**
 * The latest portal cooldown any recent job of this credential recorded (the worker writes it when the portal rate
 * limits a run). A new job, even one started by hand after the earlier job gave up, waits it out. Unreadable = none.
 */
async function loadLatestCooldown(supabase, credentialId) {
  if (!supabase || !credentialId || typeof supabase.from !== "function") return null;
  try {
    let query = supabase.from("permit_sync_jobs").select("checkpoint, updated_at").eq("credential_id", credentialId);
    if (query && typeof query.order === "function") query = query.order("updated_at", { ascending: false });
    if (query && typeof query.limit === "function") query = query.limit(8);
    const res = await query;
    const rows = res && Array.isArray(res.data) ? res.data : [];
    let latest = 0;
    for (const row of rows) {
      const t = Date.parse(row && row.checkpoint && row.checkpoint.portal_cooldown_until);
      if (Number.isFinite(t) && t > latest) latest = t;
    }
    return latest > 0 ? { portal_cooldown_until: new Date(latest).toISOString() } : null;
  } catch (_) {
    return null;
  }
}

/** Cooldown after the 1st, 2nd and 3rd-or-later Cloudflare challenge in a row: 2 h, 4 h, then 8 h. */
const CHALLENGE_COOLDOWN_SECONDS = Object.freeze([7200, 14400, 28800]);

function challengeCooldownSeconds(strike) {
  const n = Math.max(1, Math.floor(Number(strike) || 1));
  return CHALLENGE_COOLDOWN_SECONDS[Math.min(n, CHALLENGE_COOLDOWN_SECONDS.length) - 1];
}

const FINISHED_OK = new Set(["completed", "completed_with_warnings"]);

/**
 * Cloudflare challenges in a row before this attempt: this job's own count from its earlier attempts, or else the
 * newest recent job of the credential that recorded one. A job that finished after it ends the streak. A job that
 * was rate limited before challenges were counted counts as one.
 */
function challengeStreak(job, rows) {
  const own = Number(job && job.checkpoint && job.checkpoint.portal_challenge_strikes) || 0;
  let prior = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || (job && row.id && row.id === job.id)) continue;
    if (FINISHED_OK.has(row.status)) break;
    const n = Number(row.checkpoint && row.checkpoint.portal_challenge_strikes) || 0;
    if (n > 0) { prior = n; break; }
    if (row.error_code === "rate_limited") { prior = 1; break; }
  }
  return Math.max(own, prior);
}

/** challengeStreak over the credential's 8 most recent jobs. Unreadable = this job's own count. */
async function loadChallengeStreak(supabase, job) {
  const credentialId = job && job.credential_id;
  if (!supabase || !credentialId || typeof supabase.from !== "function") return challengeStreak(job, []);
  try {
    let query = supabase.from("permit_sync_jobs").select("id, status, error_code, checkpoint, updated_at").eq("credential_id", credentialId);
    if (query && typeof query.order === "function") query = query.order("updated_at", { ascending: false });
    if (query && typeof query.limit === "function") query = query.limit(8);
    const res = await query;
    return challengeStreak(job, res && Array.isArray(res.data) ? res.data : []);
  } catch (_) {
    return challengeStreak(job, []);
  }
}

module.exports = {
  CHALLENGE_COOLDOWN_SECONDS,
  challengeCooldownSeconds,
  challengeStreak,
  loadChallengeStreak,
  loadLatestCooldown,
  recordsNavigation,
  discoveryFromCheckpoint,
  cooldownRemaining,
  resumePlan,
  discoveryPlan,
  loadKnownPermitIds,
  loadPriorCheckpoint,
};
