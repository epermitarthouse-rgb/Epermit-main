#!/usr/bin/env node
"use strict";

/**
 * Points stored Arlington permit_documents rows at the object Storage actually holds.
 * Storage decodes %XX in an upload path, so a path recorded as ".../accela:attachmentList%24..." was stored
 * as ".../accela:attachmentList$..."; the read policy matches storage_path to the object name exactly.
 * Only rows whose decoded path exists in the bucket are updated. Nothing is deleted or re-downloaded.
 * Usage: node scripts/repair-arlington-storage-paths.js [--apply]
 */

require("dotenv").config({ path: require("node:path").join(__dirname, "..", ".env") });
const { getSupabaseAdmin } = require("../lib/supabase-admin.js");

const BUCKET = "permit-documents";
const PAGE = 1000;

async function allRows(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().order("id").range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...data);
    if (data.length < PAGE) return out;
  }
}

async function objectNames(supabase, prefix) {
  const out = new Set();
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase.storage.from(BUCKET).list(prefix, { limit: PAGE, offset });
    if (error) throw error;
    for (const o of data) out.add(`${prefix}/${o.name}`);
    if (data.length < PAGE) return out;
  }
}

function decodedPath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const supabase = getSupabaseAdmin();
  const permits = await allRows(() => supabase.from("permits").select("id").eq("adapter_key", "arlington-accela"));
  const counts = { candidates: 0, updated: 0, object_missing: 0, changed_since_read: 0 };
  for (const permit of permits) {
    const docs = await allRows(() => supabase.from("permit_documents")
      .select("id, storage_path").eq("permit_id", permit.id).eq("download_status", "stored"));
    const broken = docs.filter((d) => d.storage_path && decodedPath(d.storage_path) && decodedPath(d.storage_path) !== d.storage_path);
    if (!broken.length) continue;
    const names = await objectNames(supabase, `${permit.id}/files`);
    for (const doc of broken) {
      const target = decodedPath(doc.storage_path);
      if (names.has(doc.storage_path)) continue;
      counts.candidates += 1;
      if (!names.has(target)) {
        counts.object_missing += 1;
        continue;
      }
      if (!apply) continue;
      const { data, error } = await supabase.from("permit_documents")
        .update({ storage_path: target })
        .eq("id", doc.id).eq("storage_path", doc.storage_path).eq("download_status", "stored")
        .select("id");
      if (error) throw error;
      if (data.length) counts.updated += 1;
      else counts.changed_since_read += 1;
    }
  }
  console.log(JSON.stringify({ apply, permits: permits.length, ...counts }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
