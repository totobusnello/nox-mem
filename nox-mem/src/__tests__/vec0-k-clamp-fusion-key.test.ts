// 3.11.6: vec0 KNN k clamp (sqlite-vec refuses k > 4096) and the opt-in NOX_FUSION_KEY switch.
// Run: npm test

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setupEnv, buildFixture, unit } from "./research-fixture.js";

const ROOT = setupEnv("nox-mem-k-clamp-");
const TRACE = join(ROOT, "trace.jsonl");

let search: any, dbmod: any, sw: any;

before(async () => {
  await buildFixture();
  // > 512 chunks in total, real vec0 rows: 600 more on top of the base fixture.
  const { getDb } = await import("../db.js");
  const embed = await import("../embed.js");
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO chunks (source_file, chunk_type, chunk_text, created_at, updated_at)
     VALUES (?, 'note', ?, '2020-01-01 00:00:00', '2020-01-01 00:00:00')`,
  );
  for (let i = 0; i < 600; i++) {
    const id = Number(ins.run(`bulk/b${String(i).padStart(3, "0")}.md`, `alpha bulk${i} filler${i}`).lastInsertRowid);
    embed.upsertEmbedding(db, id, unit(0.6 + i * 0.001));
  }
  search = await import("../search.js");
  sw = await import("../search-switches.js");
  dbmod = await import("../db.js");
});
afterEach(() => {
  delete process.env.NOX_FUSION_KEY;
  delete process.env.NOX_SEARCH_TRACE;
  rmSync(TRACE, { force: true });
});
after(() => {
  try { dbmod.closeDb(); } catch { /* ignore */ }
  rmSync(ROOT, { recursive: true, force: true });
});

const lastTrace = (): any => JSON.parse(readFileSync(TRACE, "utf8").trim().split("\n").filter(Boolean).pop()!);

test("limit 600: dense leg runs (k clamped to 4096), no FTS fallback", async () => {
  process.env.NOX_SEARCH_TRACE = TRACE;
  const res = await search.searchHybrid("alpha", 600, false);
  const t = lastTrace();
  assert.deepEqual(t.dense.states, ["ran"], `dense states: ${JSON.stringify(t.dense.states)} notes: ${JSON.stringify(t.dense.notes)}`);
  assert.equal(t.dense.fallbackFts, undefined);
  assert.equal(t.dense.k, 4096);
  assert.deepEqual(t.dense.kClamp, { requested: 4800, used: 4096 });
  assert.ok(t.dense.candidates.length > 512, `dense candidates: ${t.dense.candidates.length}`);
  assert.ok(res.some((r: any) => r.match_type === "hybrid" || r.match_type === "semantic"));
});

test("k <= 4096 is untouched: no clamp recorded, k = 2x the semantic limit", async () => {
  process.env.NOX_SEARCH_TRACE = TRACE;
  await search.searchHybrid("alpha", 10, false);
  const t = lastTrace();
  assert.equal(t.dense.k, 80);
  assert.equal(t.dense.kClamp, undefined);
  assert.equal(sw.clampKnnK(4096), 4096);
  assert.equal(sw.clampKnnK(4097), 4096);
  assert.equal(sw.clampKnnK(1), 1);
});

test("NOX_FUSION_KEY=id keeps two same-prefix chunks of one file as two keys; prefix merges them", async () => {
  process.env.NOX_SEARCH_TRACE = TRACE;
  await search.searchHybrid("alpha", 40, false);
  const dflt = lastTrace();
  const mergedDefault = dflt.fusion.keys.find((k: any) => k.mergedIds.length > 1);
  assert.ok(mergedDefault, "default (prefix) merges the two mm.md chunks");

  process.env.NOX_FUSION_KEY = "prefix";
  await search.searchHybrid("alpha", 40, false);
  assert.deepEqual(lastTrace().fusion.keys, dflt.fusion.keys, "explicit prefix == default");

  process.env.NOX_FUSION_KEY = "id";
  await search.searchHybrid("alpha", 40, false);
  const byId = lastTrace();
  assert.ok(byId.fusion.keys.every((k: any) => k.mergedIds.length === 1), "id: no key merges two chunks");
  for (const id of mergedDefault.mergedIds) {
    assert.ok(byId.fusion.keys.some((k: any) => k.mergedIds[0] === id), `chunk ${id} has its own key`);
  }
});

test("NOX_FUSION_KEY: invalid value throws at call time; valid values parse", async () => {
  assert.equal(sw.fusionKeyMode({}), "prefix");
  assert.equal(sw.fusionKeyMode({ NOX_FUSION_KEY: "ID" }), "id");
  process.env.NOX_FUSION_KEY = "chunk";
  await assert.rejects(() => search.searchHybrid("alpha", 5, false), /NOX_FUSION_KEY/);
});
