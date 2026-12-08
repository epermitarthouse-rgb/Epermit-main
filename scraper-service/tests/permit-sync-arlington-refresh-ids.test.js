"use strict";

/**
 * Per-permit Refresh for Arlington (migration 20261208070000): the adapter-aware validator accepts bare
 * Arlington record ids only for the Arlington source; DC, Montgomery and PGC keep the numeric ProjectID rule.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { replay } = require("./helpers/replay-migrations");

const ARL = "22BG2-00000-01J2X|Building";
const NUMERIC_ONLY = "only_portal_record_ids must be 1 to 50 numeric ProjectID strings";

let db;
test.before(async () => {
  db = (await replay()).db;
});

async function validate(options, adapter) {
  try {
    await db.query("SELECT public._permit_sync_validate_options($1::jsonb, $2::text)", [JSON.stringify(options), adapter]);
    return "accepted";
  } catch (e) {
    return e.message;
  }
}

test("Arlington source accepts bare CAP|Building and CAP|Zoning ids and still accepts numeric ids", async () => {
  assert.equal(await validate({ only_portal_record_ids: [ARL] }, "arlington-accela"), "accepted");
  assert.equal(await validate({ only_portal_record_ids: ["22BG2-00000-01J2X|Zoning"] }, "arlington-accela"), "accepted");
  assert.equal(await validate({ only_portal_record_ids: ["123456"] }, "arlington-accela"), "accepted");
  assert.equal(await validate({ only_portal_record_ids: [ARL], max_files: 10 }, "arlington-accela"), "accepted");
});

test("Arlington source keeps the 1 to 50 limit and rejects other shapes", async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => `22BG2-00000-${String(i).padStart(5, "0")}|Building`);
  assert.equal(await validate({ only_portal_record_ids: many(50) }, "arlington-accela"), "accepted");
  assert.match(await validate({ only_portal_record_ids: many(51) }, "arlington-accela"), /1 to 50/);
  assert.match(await validate({ only_portal_record_ids: [] }, "arlington-accela"), /1 to 50/);
  assert.match(await validate({ only_portal_record_ids: ["arlington-accela:" + ARL] }, "arlington-accela"), /1 to 50/);
  assert.match(await validate({ only_portal_record_ids: ["22BG2-00000-01J2X|Roofing"] }, "arlington-accela"), /1 to 50/);
  assert.match(await validate({ only_portal_record_ids: [ARL], max_files: 5000 }, "arlington-accela"), /max_files/);
  assert.match(await validate({ only_portal_record_ids: [ARL], bogus: 1 }, "arlington-accela"), /unknown option/);
});

test("DC, Montgomery, PGC and an unknown adapter keep the numeric-only rule and message", async () => {
  for (const adapter of ["dc-projectdox", "montgomery-projectdox", "pgc-eplan", null]) {
    assert.equal(await validate({ only_portal_record_ids: ["123456"] }, adapter), "accepted");
    assert.equal(await validate({ only_portal_record_ids: [ARL] }, adapter), NUMERIC_ONLY);
  }
  const one = await db.query("SELECT public._permit_sync_validate_options('{\"only_portal_record_ids\":[\"123\"]}'::jsonb) AS v");
  assert.deepEqual(one.rows[0].v, { only_portal_record_ids: ["123"] });
  await assert.rejects(db.query("SELECT public._permit_sync_validate_options($1::jsonb)", [JSON.stringify({ only_portal_record_ids: [ARL] })]), new RegExp(NUMERIC_ONLY));
});
