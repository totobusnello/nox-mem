// access_count counts only what searchHybrid returns, once per search (2026-12-14).
//
// Each leg used to call recordAccess on all of its own candidates before fusion: FTS limit*2,
// dense limit*4, one FTS batch per expansion variant. A chunk in both legs got +2 and a candidate
// the fusion dropped got +1, and `last_accessed_at` (read by salience recency) moved with them.
// The ingest/consolidate duplicate lookups also counted.
//
// No provider: expansion is off, no embedding key and an empty vector index, so the dense leg
// falls back to FTS at limit*4 — which is exactly the old double count on the top results and the
// old count on fused-out candidates.
//
// Run: npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setupEnv } from "./research-fixture.js";

// Points NOX_DB_PATH at a throwaway file and clears provider keys before db.js is evaluated
// (db.js and search.js are imported dynamically below, after this line).
const ROOT = setupEnv("nox-mem-access-final-ids-");
delete process.env.GOOGLE_API_KEY;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error("network is not allowed in this test"); }) as typeof fetch;

type Row = { id: number; access_count: number; last_accessed_at: string | null };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let s: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let dbm: any;
const N = 12;
const WORDS = ["alfa", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima",
               "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey",
               "xray", "yankee", "zulu"];

before(async () => {
  dbm = await import("../db.js");
  s = await import("../search.js");
  const db = dbm.getDb();
  const ins = db.prepare("INSERT INTO chunks (source_file, chunk_text, chunk_type) VALUES (?, ?, ?)");
  for (let i = 0; i < N; i++) {
    // Every chunk matches "zebralote"; the repetitions give FTS a strict order, and the distinct
    // filler keeps the dedupe's Jaccard layer from merging them.
    const filler = WORDS.slice(i * 2, i * 2 + 2).concat(WORDS.slice((i * 2 + 7) % 26, (i * 2 + 7) % 26 + 3));
    const text = `${"zebralote ".repeat(N - i)}${filler.join(" ")} item${i}`;
    ins.run(`notes/file-${i}.md`, text, i % 2 ? "note" : "lesson");
  }
});

after(() => {
  globalThis.fetch = realFetch;
  try { dbm?.closeDb?.(); } catch { /* ignore */ }
  rmSync(ROOT, { recursive: true, force: true });
});

function snapshot(): Map<number, Row> {
  const rows = dbm.getDb().prepare("SELECT id, access_count, last_accessed_at FROM chunks ORDER BY id").all() as Row[];
  return new Map(rows.map((r) => [r.id, r]));
}

function deltas(before: Map<number, Row>, after: Map<number, Row>): Map<number, number> {
  const d = new Map<number, number>();
  for (const [id, a] of after) {
    const diff = (a.access_count ?? 0) - (before.get(id)?.access_count ?? 0);
    if (diff !== 0) d.set(id, diff);
  }
  return d;
}

test("searchHybrid: only the returned ids are counted, each exactly +1", async () => {
  const before = snapshot();
  const out = await s.searchHybrid("zebralote", 2, true, undefined, { surface: "cli" });
  const after = snapshot();
  const returned = out.map((r: { id?: number }) => r.id).filter((x: unknown): x is number => typeof x === "number");
  assert.ok(returned.length > 0 && returned.length <= 2, `returned ${returned.length}`);
  // The legs saw more than was returned (FTS 4, dense fallback 8), so the old code touched more ids.
  const d = deltas(before, after);
  assert.deepEqual([...d.keys()].sort((a, b) => a - b), [...returned].sort((a, b) => a - b));
  for (const id of returned) assert.equal(d.get(id), 1, `id ${id} counted ${d.get(id)} times`);
  for (const [id, row] of after) {
    if (returned.includes(id)) assert.notEqual(row.last_accessed_at, null);
    else assert.equal(row.last_accessed_at, before.get(id)!.last_accessed_at, `id ${id} rejuvenated without being returned`);
  }
});

test("searchHybrid: once per search, so two searches add +2 to a result returned twice", async () => {
  const before = snapshot();
  const a = await s.searchHybrid("zebralote", 3, true, undefined, { surface: "cli" });
  const b = await s.searchHybrid("zebralote", 3, true, undefined, { surface: "cli" });
  const d = deltas(before, snapshot());
  const count = new Map<number, number>();
  for (const r of [...a, ...b]) if (typeof r.id === "number") count.set(r.id, (count.get(r.id) ?? 0) + 1);
  assert.ok(count.size > 0);
  assert.deepEqual(new Map([...d].sort((x, y) => x[0] - y[0])), new Map([...count].sort((x, y) => x[0] - y[0])));
});

test("searchHybrid: trackAccess=false (probes, canary) writes nothing", async () => {
  const before = snapshot();
  const out = await s.searchHybrid("zebralote", 5, false, undefined, { surface: "http", agent: "semantic-canary" });
  assert.ok(out.length > 0);
  const after = snapshot();
  assert.equal(deltas(before, after).size, 0);
  for (const [id, row] of after) assert.equal(row.last_accessed_at, before.get(id)!.last_accessed_at);
});

test("finalAccessIds: each id once, ids missing skipped, order kept", () => {
  assert.deepEqual(s._internals.finalAccessIds([{ id: 3 }, {}, { id: 1 }, { id: 3 }]), [3, 1]);
  assert.deepEqual(s._internals.finalAccessIds([]), []);
});

// Source guard: the callers that are not someone retrieving must pass trackAccess=false explicitly
// (the default is true). A behavioural test of each would need its whole pipeline; the explicit
// argument is the contract, and this fails the moment one is dropped or a new call is added without it.
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const NON_RETRIEVAL_CALLERS: Array<[string, RegExp, number]> = [
  // [file, call pattern, expected number of calls]
  ["dedup.ts", /\bsearch\(/g, 2],
  ["consolidate.ts", /\bsearch\(/g, 1],
];

function callArgs(src: string, start: number): string {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(start + 1, i);
  }
  throw new Error("unbalanced call");
}

function topLevelArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const ch of args) {
    if ("([{".includes(ch)) depth++;
    if (")]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

for (const [file, re, expected] of NON_RETRIEVAL_CALLERS) {
  test(`${file}: every search call passes trackAccess=false`, () => {
    const src = readFileSync(join(SRC, file), "utf8");
    const calls = [...src.matchAll(re)].filter((m) => !/^\s*(?:\/\/|\*)/.test(src.slice(src.lastIndexOf("\n", m.index!) + 1, m.index!)));
    assert.equal(calls.length, expected, `${file}: expected ${expected} calls, found ${calls.length}`);
    for (const m of calls) {
      const args = topLevelArgs(callArgs(src, m.index! + m[0].length - 1));
      assert.equal(args[2], "false", `${file}: ${m[0]}${args.join(", ")}) does not pass trackAccess=false`);
    }
  });
}

test("searchHybrid: the legs pass trackAccess=false and recordAccess runs once on the returned ids", () => {
  const src = readFileSync(join(SRC, "search.ts"), "utf8");
  const start = src.indexOf("export async function searchHybrid(");
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf("\n}\n", start));
  const legCalls = [...body.matchAll(/\b(?:search|searchSemantic)\(/g)];
  assert.equal(legCalls.length, 3);
  for (const m of legCalls) {
    const args = topLevelArgs(callArgs(body, m.index! + m[0].length - 1));
    assert.equal(args[2], "false", `leg ${m[0]}${args.join(", ")}) still tracks access`);
  }
  assert.equal([...body.matchAll(/recordAccess\(/g)].length, 1);
  assert.match(body, /recordAccess\(getDb\(\), finalAccessIds\(final\), trackAccess\)/);
});
