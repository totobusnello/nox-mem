// 3.11.5 research switches: each one does what it says, and the trace changes nothing.
// Run: npm test

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setupEnv, buildFixture, project } from "./research-fixture.js";

const ROOT = setupEnv("nox-mem-switches-");
const TRACE = join(ROOT, "trace.jsonl");
const SWITCHES = ["NOX_FTS_CANDIDATES", "NOX_DEDUP_SKIP", "NOX_RRF_K", "NOX_RRF_W_FTS", "NOX_RRF_W_SEM", "NOX_SEARCH_TRACE", "NOX_API_TOKEN"];

let search: any, dedupMod: any, dbmod: any;

before(async () => {
  await buildFixture();
  search = await import("../search.js");
  dedupMod = await import("../search-dedup.js");
  dbmod = await import("../db.js");
});
afterEach(() => {
  for (const k of SWITCHES) delete process.env[k];
  rmSync(TRACE, { force: true });
});
after(() => {
  try { dbmod.closeDb(); } catch { /* ignore */ }
  rmSync(ROOT, { recursive: true, force: true });
});

const readTraces = (): any[] =>
  readFileSync(TRACE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

async function traced(q: string, limit: number, env: Record<string, string> = {}): Promise<{ results: any[]; trace: any }> {
  Object.assign(process.env, env, { NOX_SEARCH_TRACE: TRACE });
  rmSync(TRACE, { force: true });
  const results = await search.searchHybrid(q, limit, false);
  const t = readTraces();
  assert.equal(t.length, 1, "one trace line per searchHybrid call");
  return { results, trace: t[0] };
}

// ─── NOX_FTS_CANDIDATES ───────────────────────────────────────────────────────

test("NOX_FTS_CANDIDATES: the 21st FTS match enters with 50, not with the default", () => {
  const base = search.search("alpha", 100, false);
  assert.equal(base.length, 20, "default LIMIT 20");
  process.env.NOX_FTS_CANDIDATES = "50";
  const wide = search.search("alpha", 100, false);
  assert.ok(wide.length > 20, `with 50: ${wide.length}`);
  const baseIds = new Set(base.map((r: any) => r.id));
  assert.ok(wide.some((r: any) => !baseIds.has(r.id)), "a chunk outside the default top 20 entered");
  process.env.NOX_FTS_CANDIDATES = "5";
  assert.equal(search.search("alpha", 100, false).length, 5);
});

test("NOX_FTS_CANDIDATES reaches the hybrid FTS leg (trace: SQL limit and candidate count)", async () => {
  const d = await traced("alpha", 15);
  assert.equal(d.trace.fts[0].attempts[0].limit, 20);
  assert.equal(d.trace.fts[0].candidates.length, 20);
  const w = await traced("alpha", 15, { NOX_FTS_CANDIDATES: "50" });
  assert.equal(w.trace.fts[0].attempts[0].limit, 50);
  assert.ok(w.trace.fts[0].candidates.length > 20);
  assert.equal(w.trace.switches.ftsCandidates, 50);
});

// ─── NOX_DEDUP_SKIP: planted cases through dedupe() ──────────────────────────

let nextId = 1;
function mk(file: string, type: string, text: string, section: string | null = null): any {
  return { id: nextId++, score: 1, source_file: file, chunk_type: type, chunk_text: text, source_date: null, section };
}
const uniq = (n: number) => `distinct text number ${n} ` + `w${n}x `.repeat(8);
const ids = (rs: any[]) => rs.map((r) => r.id);
function withSkip<T>(skip: string, fn: () => T): T {
  process.env.NOX_DEDUP_SKIP = skip;
  try { return fn(); } finally { delete process.env.NOX_DEDUP_SKIP; }
}

test("L1: 4th chunk of a file (entity, cap 3 in L4) is kept only when L1 is skipped", () => {
  // limit 10 → type cap 6. X1..X6 fill the "code" cap, so A1 (code) is benched by L3 and
  // refilled LAST; without L1, A4 reaches L4 ahead of A1 and takes its slot (entity cap 3).
  const mkList = () => {
    const xs = [1, 2, 3, 4, 5, 6].map((i) => mk(`x${i}.md`, "code", uniq(i)));
    const a = [
      mk("a.md", "code", uniq(11), "compiled"), mk("a.md", "lesson", uniq(12), "compiled"),
      mk("a.md", "lesson", uniq(13), "compiled"), mk("a.md", "lesson", uniq(14), "compiled"),
    ];
    return { list: [...xs, ...a], a4: a[3], a1: a[0] };
  };
  const on = mkList();
  const outOn = dedupMod.dedupe(on.list, 10);
  assert.ok(!ids(outOn).includes(on.a4.id), "A4 dropped by L1");
  assert.ok(ids(outOn).includes(on.a1.id));
  const off = mkList();
  const outOff = withSkip("L1", () => dedupMod.dedupe(off.list, 10));
  assert.ok(ids(outOff).includes(off.a4.id), "A4 kept when L1 skipped");
});

test("L2: a near-duplicate is kept only when L2 is skipped", () => {
  const prefix = "the quick brown fox jumps over the lazy dog while the cat watches quietly from the old wooden fence";
  const mkList = () => [mk("a.md", "note", prefix + " one"), mk("b.md", "note", prefix + " two"), mk("c.md", "lesson", uniq(3))];
  const on = mkList();
  assert.ok(!ids(dedupMod.dedupe(on, 5)).includes(on[1].id), "dropped by L2");
  const off = mkList();
  assert.ok(ids(withSkip("L2", () => dedupMod.dedupe(off, 5))).includes(off[1].id), "kept when L2 skipped");
});

test("L3: the 4th chunk of one type (limit 5 → cap 3) is kept only when L3 is skipped", () => {
  const mkList = () => [
    ...[1, 2, 3, 4, 5].map((i) => mk(`c${i}.md`, "code", uniq(i))),
    ...[6, 7, 8].map((i) => mk(`n${i}.md`, "note", uniq(i))),
  ];
  const on = mkList();
  const outOn = dedupMod.dedupe(on, 5);
  assert.equal(outOn.filter((r: any) => r.chunk_type === "code").length, 3, "type cap 3 with filler available");
  assert.ok(!ids(outOn).includes(on[3].id));
  const off = mkList();
  const outOff = withSkip("L3", () => dedupMod.dedupe(off, 5));
  assert.equal(outOff.filter((r: any) => r.chunk_type === "code").length, 5);
  assert.ok(ids(outOff).includes(off[3].id));
});

test("L4: the 3rd non-entity chunk of a file is kept only when L4 is skipped (L1 allows 3)", () => {
  const mkList = () => [mk("f.md", "note", uniq(1)), mk("f.md", "lesson", uniq(2)), mk("f.md", "decision", uniq(3)), mk("g.md", "fact", uniq(4))];
  const on = mkList();
  assert.ok(!ids(dedupMod.dedupe(on, 5)).includes(on[2].id), "dropped by L4 (cap 2)");
  const off = mkList();
  assert.ok(ids(withSkip("L4", () => dedupMod.dedupe(off, 5))).includes(off[2].id), "kept when L4 skipped");
});

test("skipping every layer returns the input head up to the limit; NOX_DEDUP_SKIP is case/space tolerant", () => {
  const l = [1, 2, 3, 4, 5, 6].map((i) => mk("same.md", "note", uniq(i)));
  assert.equal(withSkip(" l1 , L2,l3,L4 ", () => dedupMod.dedupe(l, 4)).length, 4);
});

test("dedupe trace: input, output and dropped ids with reasons, per layer", async () => {
  const d = await traced("alpha", 5);
  const layers = d.trace.dedupe.layers;
  assert.deepEqual(layers.map((l: any) => l.layer), ["L1", "L2", "L3", "L4"]);
  assert.deepEqual(layers[0].input, d.trace.fusion.preDedupIds);
  assert.deepEqual(layers[3].output, d.trace.dedupe.final);
  assert.deepEqual(d.trace.final, d.results.map((r: any) => r.id));
  const reasons = [...new Set(layers.flatMap((l: any) => l.dropped.map((x: any) => String(x.reason))))] as string[];
  assert.ok(reasons.some((r) => r.startsWith("L1:") || r.startsWith("L4:")), reasons.join());
  for (const l of layers) {
    // everything that left a layer is accounted for: output + dropped == input
    assert.deepEqual([...l.output, ...l.dropped.map((x: any) => x.id)].sort(), [...l.input].sort(), l.layer);
  }
  const s = await traced("alpha", 5, { NOX_DEDUP_SKIP: "L2,L4" });
  assert.deepEqual(s.trace.dedupe.layers.map((l: any) => l.skipped), [false, true, false, true]);
});

// ─── RRF switches ─────────────────────────────────────────────────────────────

interface FusedKey { key: string; fused: number; contributions: Array<{ list: string; rank: number; weight: number; rrf: number }> }
type P = { k: number; wFts: number; wSem: number };
const predicted = (k: FusedKey, p: P) =>
  k.contributions.reduce((s, c) => s + (c.list === "dense" ? p.wSem : p.wFts) / (p.k + c.rank + 1), 0);
const orderOf = (keys: FusedKey[]) => keys.map((k) => k.key);

async function predictedOrderChange(env: Record<string, string>, p: P) {
  const def = await traced("alpha", 10);
  const alt = await traced("alpha", 10, env);
  const defKeys: FusedKey[] = def.trace.fusion.keys;
  const altKeys: FusedKey[] = alt.trace.fusion.keys;
  // sanity: the default trace obeys the default formula
  for (const k of defKeys) assert.ok(Math.abs(predicted(k, { k: 60, wFts: 1, wSem: 1 }) - k.fused) < 1e-12);
  // same raw ranks in both runs (the switches only touch the fusion)
  const rank = (ks: FusedKey[]) => JSON.stringify(ks.map((k) => [k.key, k.contributions.map((c) => [c.list, c.rank])]).sort());
  assert.equal(rank(altKeys), rank(defKeys), "list ranks are unchanged, only the fusion differs");
  // predicted order from the DEFAULT run's raw ranks and the NEW parameters
  const pred = new Map(defKeys.map((k) => [k.key, predicted(k, p)] as const));
  const obs = orderOf(altKeys);
  for (let i = 0; i + 1 < obs.length; i++) assert.ok(pred.get(obs[i]!)! >= pred.get(obs[i + 1]!)! - 1e-12, `position ${i}`);
  assert.notDeepEqual(obs, orderOf(defKeys), "the fused order changed");
  assert.notDeepEqual(alt.results.map((r: any) => r.id), def.results.map((r: any) => r.id), "and so did the final top 10");
  return { def, alt };
}

test("NOX_RRF_W_SEM=2: fused order equals the one predicted from the raw ranks, and differs from the default", async () => {
  const { alt } = await predictedOrderChange({ NOX_RRF_W_SEM: "2" }, { k: 60, wFts: 1, wSem: 2 });
  assert.equal(alt.trace.switches.rrf.wSem, 2);
  assert.ok(alt.trace.fusion.keys.some((k: any) => k.contributions.some((c: any) => c.list === "dense" && c.weight === 2)));
});

test("NOX_RRF_K=10: fused order equals the one predicted from the raw ranks, and differs from the default", async () => {
  const { alt } = await predictedOrderChange({ NOX_RRF_K: "10" }, { k: 10, wFts: 1, wSem: 1 });
  assert.equal(alt.trace.switches.rrf.k, 10);
});

test("NOX_RRF_W_FTS=0: FTS lists weigh nothing, the dense list decides the top", async () => {
  const z = await traced("alpha", 10, { NOX_RRF_W_FTS: "0" });
  for (const k of z.trace.fusion.keys) {
    for (const c of k.contributions) assert.equal(c.weight, c.list === "dense" ? 1 : 0);
  }
  assert.ok(z.trace.fusion.keys[0].contributions.some((c: any) => c.list === "dense"));
});

// ─── Trace ────────────────────────────────────────────────────────────────────

test("trace on vs off: identical results (ids, scores, order, match_type)", async () => {
  for (const [q, limit] of [["alpha", 5], ["alpha zebra", 10], ["zebra", 15]] as const) {
    const off = project(await search.searchHybrid(q, limit, false));
    const on = project((await traced(q, limit)).results);
    assert.deepEqual(on, off, `${q}|${limit}`);
  }
  // also with switches active
  Object.assign(process.env, { NOX_FTS_CANDIDATES: "40", NOX_DEDUP_SKIP: "L2", NOX_RRF_K: "20", NOX_RRF_W_SEM: "1.5" });
  const off = project(await search.searchHybrid("alpha", 10, false));
  const on = project((await traced("alpha", 10)).results);
  assert.deepEqual(on, off);
});

test("trace content: env, FTS params + raw bm25, dense k + distances, leg states, fusion with merged ids, cuts", async () => {
  const { trace, results } = await traced("alpha", 10, { NOX_RRF_K: "30", NOX_API_TOKEN: "secret-should-not-leak" });
  assert.equal(trace.query, "alpha");
  assert.equal(trace.env.NOX_RRF_K, "30");
  assert.ok(!("NOX_API_TOKEN" in trace.env), "credentials are not traced");
  assert.ok(!JSON.stringify(trace).includes("secret-should-not-leak"));
  const f = trace.fts[0];
  assert.deepEqual(f.states, ["ran"]);
  assert.equal(f.attempts[0].match, '"alpha"'); // OR-mode expression is the default since 3.11.3
  assert.deepEqual(f.attempts[0].params, ['"alpha"']);
  assert.ok(f.candidates.every((c: any) => typeof c.bm25 === "number" && typeof c.score === "number" && typeof c.id === "number"));
  assert.deepEqual(f.returned, f.candidates.slice(0, 20).map((c: any) => c.id));
  assert.deepEqual(trace.dense.states, ["ran"]);
  assert.equal(trace.dense.k, 80); // semantic limit = (limit*2)*2, KNN k = 2x that
  assert.ok(trace.dense.candidates.every((c: any) => typeof c.distance === "number"));
  const merged = trace.fusion.keys.find((k: any) => k.mergedIds.length > 1);
  assert.ok(merged, "a fusion key that merged two chunk ids");
  assert.ok(merged.mergedIds.includes(merged.representativeId));
  assert.equal(trace.fusion.preDedupCut, 30);
  assert.deepEqual(trace.fusion.order.slice(0, 3), trace.fusion.keys.slice(0, 3).map((k: any) => k.representativeId));
  assert.deepEqual(trace.final, results.map((r: any) => r.id));
  // one more call appends a second line
  await search.searchHybrid("zebra", 5, false);
  assert.equal(readTraces().length, 2);
});

test("no NOX_SEARCH_TRACE → no file written", async () => {
  await search.searchHybrid("alpha", 5, false);
  assert.equal(existsSync(TRACE), false);
});
