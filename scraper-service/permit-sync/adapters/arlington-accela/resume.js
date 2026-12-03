"use strict";

/**
 * Discovery already stored on a job is reused. My Records is not opened again
 * unless that discovery is missing or was incomplete.
 * A cooldown timestamp refuses a new browser session until it has passed.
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

module.exports = {
  recordsNavigation,
  discoveryFromCheckpoint,
  cooldownRemaining,
  resumePlan,
  loadPriorCheckpoint,
};
