// FTS5 OR fallback — natural-language questions on keyless installs.
//
// FTS5 ANDs a space-separated query, so "when was the zebra migration" matches
// nothing unless every filler word is in the chunk. search() retries with an OR
// of the content terms, but ONLY when the AND query returned zero rows, and only
// when NOX_FTS_OR_FALLBACK allows it (auto = the resolved embedding provider has no key).
//
// The DB is isolated with NOX_DB_PATH in a mkdtemp BEFORE db.js is imported.
//
// Run: npm test  (or: npx tsc -p tsconfig.test.json && node --test dist/__tests__/fts-or-fallback.test.js)

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseTemporalFilter } from "../lib/dates.js";

const TMP_ROOT = mkdtempSync(join(process.env.NOX_TEST_TMP_ROOT || tmpdir(), "nox-mem-fts-or-test-"));
process.env.NOX_DB_PATH = join(TMP_ROOT, "test.db");
delete process.env.GEMINI_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.NOX_FTS_OR_FALLBACK;
delete process.env.NOX_EMBEDDING_API_KEY;
delete process.env.NOX_EMBED_API_KEY;

const NOW = Date.parse("2026-09-28T12:00:00Z");
const QUESTION = "when was the zebra migration";

let getDb: any, closeDb: any, search: any, buildFtsOrQuery: any, ftsOrFallbackEnabled: any, hybridFtsQueryMode: any;
let expansionEnvEnabled: any, isExpansionEnabled: any;

before(async () => {
  ({ getDb, closeDb } = await import("../db.js"));
  ({ search, buildFtsOrQuery, ftsOrFallbackEnabled, hybridFtsQueryMode } = await import("../search.js"));
  ({ expansionEnvEnabled, isExpansionEnabled } = await import("../search-expansion.js"));
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO chunks (source_file, chunk_type, chunk_text, source_date, created_at, updated_at)
     VALUES (?, 'other', ?, NULL, ?, ?)`,
  );
  // The chunk the question must find (none of when/was/the is in it).
  ins.run("zebra.md", "zebra migration yesterday", "2026-09-01 08:00:00", "2026-09-01 08:00:00");
  // AND-vs-OR discriminator: "aardvark tunnel" ANDs to fig.md only; OR would add fig2.md.
  ins.run("fig.md", "aardvark tunnel survey", "2026-09-01 08:00:00", "2026-09-01 08:00:00");
  ins.run("fig2.md", "aardvark burrow notes", "2026-09-01 08:00:00", "2026-09-01 08:00:00");
  // Temporal pair for the OR branch: same words, different age.
  ins.run("quokka-old.md", "quokka census results", "2026-01-10 08:00:00", "2026-01-10 08:00:00");
  ins.run("quokka-new.md", "quokka census results", "2026-09-26T10:00:00.000Z", "2026-09-26T10:00:00.000Z");
});

after(() => {
  closeDb();
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

// Each test sets exactly the env it needs; the gate must be read per call.
beforeEach(() => {
  delete process.env.NOX_EMBEDDING_PROVIDER;
  delete process.env.NOX_EMBED_PROVIDER;
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.NOX_FTS_OR_FALLBACK;
});

const files = (rs: Array<{ source_file: string }>) => rs.map((r) => r.source_file).sort();

// ─── helpers ─────────────────────────────────────────────────────────────────

test("buildFtsOrQuery: stopwords out, terms quoted, ORed, deduplicated", () => {
  assert.equal(buildFtsOrQuery(QUESTION), '"zebra" OR "migration"');
  assert.equal(buildFtsOrQuery("Zebra zebra ZEBRA migration"), '"Zebra" OR "migration"');
  assert.equal(buildFtsOrQuery("quando foi a migração da zebra"), '"migração" OR "zebra"');
});

test("buildFtsOrQuery: only stopwords ⇒ null; embedded quotes are doubled", () => {
  assert.equal(buildFtsOrQuery("what is the"), null);
  assert.equal(buildFtsOrQuery("o que é"), null);
  assert.equal(buildFtsOrQuery('a"b'), '"a""b"');
});

test("ftsOrFallbackEnabled: gate matrix", () => {
  assert.equal(ftsOrFallbackEnabled({}), true);
  // Any key the embedding provider resolves counts as "has embeddings".
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_API_KEY: "k" }), false);
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBED_API_KEY: "k" }), false);
  assert.equal(ftsOrFallbackEnabled({ NOX_FTS_OR_FALLBACK: "auto" }), true);
  assert.equal(ftsOrFallbackEnabled({ GEMINI_API_KEY: "k" }), false);
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "k" }), false);
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBED_PROVIDER: "openai", OPENAI_API_KEY: "k" }), false);
  assert.equal(ftsOrFallbackEnabled({ NOX_FTS_OR_FALLBACK: "on", GEMINI_API_KEY: "k" }), true);
  assert.equal(ftsOrFallbackEnabled({ NOX_FTS_OR_FALLBACK: "off" }), false);
});

test("ftsOrFallbackEnabled: only the RESOLVED provider's key counts (stray OPENAI_API_KEY)", () => {
  // Default provider is gemini: an OPENAI_API_KEY left in the shell for other
  // tools is not an embedding key for it, so the fallback must stay ON.
  assert.equal(ftsOrFallbackEnabled({ OPENAI_API_KEY: "k" }), true);
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_PROVIDER: "gemini", OPENAI_API_KEY: "k" }), true);
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBED_PROVIDER: "gemini", OPENAI_API_KEY: "k" }), true);
  // Mirror image: provider=openai and only a Gemini key ⇒ no usable key ⇒ ON.
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_PROVIDER: "openai", GEMINI_API_KEY: "k" }), true);
  // The provider-agnostic key names still apply to gemini and openai.
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_PROVIDER: "openai", NOX_EMBEDDING_API_KEY: "k" }), false);
  // voyage is a stub that cannot embed; unknown names throw at selection: no
  // usable embeddings either way ⇒ fallback ON.
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_PROVIDER: "voyage", GEMINI_API_KEY: "k" }), true);
  assert.equal(ftsOrFallbackEnabled({ NOX_EMBEDDING_PROVIDER: "nope", GEMINI_API_KEY: "k" }), true);
  // Explicit modes keep overriding, whatever the keys are.
  assert.equal(ftsOrFallbackEnabled({ NOX_FTS_OR_FALLBACK: "off", OPENAI_API_KEY: "k" }), false);
  assert.equal(ftsOrFallbackEnabled({ NOX_FTS_OR_FALLBACK: "on", GEMINI_API_KEY: "k" }), true);
});

// ─── search() ────────────────────────────────────────────────────────────────

test("(1) auto, no key: a natural-language question finds the chunk", () => {
  assert.deepEqual(files(search(QUESTION, 10, false)), ["zebra.md"]);
});

test("(2) auto WITH an embedding key in the env: same question returns [] as before", () => {
  process.env.GEMINI_API_KEY = "test-key";
  assert.deepEqual(search(QUESTION, 10, false), []);
  delete process.env.GEMINI_API_KEY;
  process.env.NOX_EMBEDDING_PROVIDER = "openai";
  process.env.OPENAI_API_KEY = "test-key";
  try {
    assert.deepEqual(search(QUESTION, 10, false), []);
  } finally {
    delete process.env.NOX_EMBEDDING_PROVIDER;
  }
});

test("(2b) a stray OPENAI_API_KEY with the default gemini provider keeps the fallback ON", () => {
  process.env.OPENAI_API_KEY = "stray-key";
  assert.deepEqual(files(search(QUESTION, 10, false)), ["zebra.md"]);
});

test("(3) off: [] even without a key", () => {
  process.env.NOX_FTS_OR_FALLBACK = "off";
  assert.deepEqual(search(QUESTION, 10, false), []);
});

test("on: forces the fallback even with a key", () => {
  process.env.NOX_FTS_OR_FALLBACK = "on";
  process.env.GEMINI_API_KEY = "test-key";
  assert.deepEqual(files(search(QUESTION, 10, false)), ["zebra.md"]);
});

test("(4) AND already hits: result identical (order and scores) with the fallback on and off", () => {
  process.env.NOX_FTS_OR_FALLBACK = "on";
  const on = search("aardvark tunnel", 10, false);
  process.env.NOX_FTS_OR_FALLBACK = "off";
  const off = search("aardvark tunnel", 10, false);
  assert.deepEqual(files(off), ["fig.md"]); // OR would also have pulled fig2.md
  assert.deepEqual(on, off);
});

test("(5) stopwords only: no fallback, even forced on", () => {
  process.env.NOX_FTS_OR_FALLBACK = "on";
  assert.deepEqual(search("what was the", 10, false), []);
  assert.deepEqual(search("o que é a", 10, false), []);
});

test("(6) the temporal filter is honoured on the OR branch", () => {
  const q = "when was the quokka census";
  assert.deepEqual(files(search(q, 10, false)), ["quokka-new.md", "quokka-old.md"]);
  const since = parseTemporalFilter({ changedSince: "7d" }, NOW);
  assert.deepEqual(files(search(q, 10, false, since)), ["quokka-new.md"]);
  const asOf = parseTemporalFilter({ asOf: "2026-02-01" }, NOW);
  assert.deepEqual(files(search(q, 10, false, asOf)), ["quokka-old.md"]);
});

// ---- 3.11.3: hybrid search queries its FTS leg with OR; query expansion off by default ----

test("hybridFtsQueryMode: OR by default, AND only on explicit rollback", () => {
  assert.equal(hybridFtsQueryMode({}), "or");
  assert.equal(hybridFtsQueryMode({ NOX_HYBRID_FTS_QUERY: "or" }), "or");
  assert.equal(hybridFtsQueryMode({ NOX_HYBRID_FTS_QUERY: " AND " }), "and");
  assert.equal(hybridFtsQueryMode({ NOX_HYBRID_FTS_QUERY: "whatever" }), "or");
});

test("search(…, {ftsQuery: 'or'}): finds the chunk even WITH an embedding key (no AND attempt)", () => {
  process.env.GEMINI_API_KEY = "k"; // AND path would return nothing and the fallback is off with a key
  assert.deepEqual(search(QUESTION, 5, false).map((r: any) => r.source_file), []);
  const or = search(QUESTION, 5, false, undefined, { ftsQuery: "or" }).map((r: any) => r.source_file);
  assert.deepEqual(or, ["zebra.md"]);
});

test("search(…, {ftsQuery: 'or'}): OR semantics even when AND would have matched", () => {
  process.env.GEMINI_API_KEY = "k";
  const and = search("aardvark tunnel", 5, false).map((r: any) => r.source_file).sort();
  assert.deepEqual(and, ["fig.md"]);
  const or = search("aardvark tunnel", 5, false, undefined, { ftsQuery: "or" }).map((r: any) => r.source_file).sort();
  assert.deepEqual(or, ["fig.md", "fig2.md"]);
});

test("search(…, {ftsQuery: 'or'}) with only stopwords falls back to the sanitized query", () => {
  assert.doesNotThrow(() => search("what is the", 5, false, undefined, { ftsQuery: "or" }));
});

test("query expansion: off unless NOX_QUERY_EXPANSION is on; the meta row stays a kill switch", () => {
  const saved = process.env.NOX_QUERY_EXPANSION;
  try {
    assert.equal(expansionEnvEnabled({}), false);
    assert.equal(expansionEnvEnabled({ NOX_QUERY_EXPANSION: "on" }), true);
    assert.equal(expansionEnvEnabled({ NOX_QUERY_EXPANSION: "1" }), true);
    assert.equal(expansionEnvEnabled({ NOX_QUERY_EXPANSION: "off" }), false);
    const db = getDb();
    db.prepare("INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES ('expansion_enabled', 'true', datetime('now'))").run();
    delete process.env.NOX_QUERY_EXPANSION;
    assert.equal(isExpansionEnabled(), false, "seeded 'true' row must not turn expansion on");
    process.env.NOX_QUERY_EXPANSION = "on";
    assert.equal(isExpansionEnabled(), true);
    db.prepare("UPDATE meta SET value = 'false' WHERE key = 'expansion_enabled'").run();
    assert.equal(isExpansionEnabled(), false, "meta 'false' still switches it off");
  } finally {
    if (saved === undefined) delete process.env.NOX_QUERY_EXPANSION; else process.env.NOX_QUERY_EXPANSION = saved;
  }
});
