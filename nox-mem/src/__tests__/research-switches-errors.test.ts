// 3.11.5 trace: failures are states, never silently valid lists.
// Each injected failure must (a) leave searchHybrid's result what it was before 3.11.5 (the FTS error is
// still turned into an empty list, the dense failure still falls back to FTS) and (b) show up in the trace.
// Run: npm test

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setupEnv, buildFixture, QUERY_VEC } from "./research-fixture.js";

const ROOT = setupEnv("nox-mem-switch-errors-");
const TRACE = join(ROOT, "trace.jsonl");

let search: any, dbmod: any, embed: any;

before(async () => {
  // Chunks only: the vector index starts EMPTY (scenario 1).
  await buildFixture({ withVectors: false });
  search = await import("../search.js");
  dbmod = await import("../db.js");
  embed = await import("../embed.js");
  process.env.NOX_SEARCH_TRACE = TRACE;
});
afterEach(() => {
  embed.__setEmbedForTests(async () => QUERY_VEC);
  rmSync(TRACE, { force: true });
});
after(() => {
  delete process.env.NOX_SEARCH_TRACE;
  try { dbmod.closeDb(); } catch { /* ignore */ }
  rmSync(ROOT, { recursive: true, force: true });
});

async function run(q = "alpha", limit = 5): Promise<{ results: any[]; trace: any }> {
  const results = await search.searchHybrid(q, limit, false);
  const lines = readFileSync(TRACE, "utf8").trim().split("\n");
  return { results, trace: JSON.parse(lines[lines.length - 1]!) };
}

/** Make the FTS statement fail at prepare() or at all(). */
function breakFts(mode: "prepare" | "all"): () => void {
  const db = dbmod.getDb();
  const orig = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => {
    if (typeof sql === "string" && sql.includes("chunks_fts MATCH")) {
      if (mode === "prepare") throw new Error("injected: prepare failed");
      const stmt = orig(sql);
      return new Proxy(stmt, { get: (t: any, p) => (p === "all" ? () => { throw new Error("injected: all failed"); } : t[p].bind(t)) });
    }
    return orig(sql);
  };
  return () => { delete (db as any).prepare; };
}

test("vector index empty: dense leg is state `fallback` (vector_index_empty), standing in with an FTS list", async () => {
  const { results, trace } = await run();
  assert.ok(trace.dense.states.includes("fallback"), JSON.stringify(trace.dense.states));
  assert.ok(trace.dense.notes.includes("vector_index_empty"));
  assert.deepEqual(trace.dense.candidates, [], "no dense candidates were produced");
  assert.ok(trace.dense.fallbackFts.candidates.length > 0, "the list in the dense slot is an FTS list, recorded as such");
  assert.deepEqual(trace.dense.fallbackFts.states, ["ran"]);
  // the fusion still counts that FTS list as the "dense" batch (3.11.4 behaviour, unchanged)
  assert.ok(trace.fusion.keys.some((k: any) => k.contributions.some((c: any) => c.list === "dense")));
  assert.ok(results.length > 0);
});

test("FTS prepare() throws: leg is sql_error with the message; hybrid result is still the (dense) list", async () => {
  const restore = breakFts("prepare");
  try {
    const { results, trace } = await run();
    assert.ok(trace.fts[0].states.includes("sql_error"), JSON.stringify(trace.fts[0]));
    assert.match(trace.fts[0].notes.join(" "), /injected: prepare failed/);
    assert.deepEqual(trace.fts[0].candidates, []);
    assert.ok(Array.isArray(results)); // swallowed as before, not thrown
  } finally { restore(); }
});

test("FTS all() throws: leg is sql_error; the attempt records the error", async () => {
  const restore = breakFts("all");
  try {
    const { trace } = await run();
    assert.ok(trace.fts[0].states.includes("sql_error"));
    assert.equal(trace.fts[0].attempts[0].error, "injected: all failed");
    assert.notEqual(trace.fts[0].states[trace.fts[0].states.length - 1], "ran");
  } finally { restore(); }
});

test("zero FTS matches is `zero_matches`, not a silent empty list", async () => {
  const { trace } = await run("qqqqzzzz", 5);
  assert.deepEqual(trace.fts[0].states, ["zero_matches"]);
  assert.equal(trace.fts[0].attempts[0].rows, 0);
});

test("embedding failure (vector index non-empty): dense leg is `fallback` with the error text", async () => {
  const db = dbmod.getDb();
  const id = (db.prepare("SELECT id FROM chunks LIMIT 1").get() as { id: number }).id;
  embed.upsertEmbedding(db, id, QUERY_VEC); // index no longer empty
  embed.__setEmbedForTests(async () => { throw new Error("injected: embedding provider down"); });
  const { results, trace } = await run();
  assert.ok(trace.dense.states.includes("fallback"));
  assert.match(trace.dense.notes.join(" "), /injected: embedding provider down/);
  assert.ok(trace.dense.fallbackFts, "the FTS stand-in is recorded");
  assert.ok(results.length > 0);
});

test("healthy dense leg afterwards: `ran` with its k and distances (the states are not sticky)", async () => {
  const { trace } = await run();
  assert.deepEqual(trace.dense.states, ["ran"]);
  assert.equal(typeof trace.dense.k, "number");
});
