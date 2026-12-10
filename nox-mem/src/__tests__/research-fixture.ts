// Shared fixture for the 3.11.5 research-switch tests (parity, switches, errors).
// Uses only public APIs that already exist in 3.11.4, so parity-dump.ts can run
// unchanged against a v3.11.4 checkout to freeze the reference output.
//
// The store is built with direct SQL (control over chunk_type, section, files) and
// a deterministic fake embedder: no network, no provider.

import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DIM = 8;
export const QUERY_VEC = unit(0);

/** Unit vector at angle `theta` in the first two dimensions. */
export function unit(theta: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = Math.cos(theta);
  v[1] = Math.sin(theta);
  return v;
}

export function setupEnv(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(process.env.NOX_TEST_TMP_ROOT || tmpdir(), prefix)));
  process.env.NOX_DB_PATH = join(root, "t.db");
  process.env.NOX_EMBEDDING_DIM = String(DIM);
  process.env.NOX_SALIENCE_MODE = "off";
  delete process.env.OPENCLAW_WORKSPACE;
  for (const k of [
    "GEMINI_API_KEY", "OPENAI_API_KEY", "NOX_EMBEDDING_API_KEY", "NOX_EMBED_API_KEY", "NOX_QUERY_EXPANSION",
    "NOX_FTS_CANDIDATES", "NOX_DEDUP_SKIP", "NOX_RRF_K", "NOX_RRF_W_FTS", "NOX_RRF_W_SEM", "NOX_SEARCH_TRACE",
    "NOX_FUSION_KEY", "NOX_HYBRID_FTS_QUERY", "NOX_FTS_OR_FALLBACK", "NOX_TEMPORAL_PATH",
  ]) delete process.env[k];
  return root;
}

export interface FixtureChunk {
  file: string;
  type: string;
  text: string;
  theta: number | null; // null: no vector
  section?: string | null;
}

export function fixtureChunks(): FixtureChunk[] {
  const out: FixtureChunk[] = [];
  const types = ["note", "lesson", "decision", "code", "conversation", "fact"];
  // 24 files, 1 chunk each, all matching "alpha" (>20 FTS matches with the rest).
  for (let i = 1; i <= 24; i++) {
    const n = String(i).padStart(2, "0");
    out.push({
      file: `many/m${n}.md`,
      type: types[i % types.length]!,
      text: `alpha m${n} ` + "alpha ".repeat(i % 5) + `filler${n} `.repeat(3) + "lorem ipsum dolor ".repeat(i % 4),
      theta: 0.05 * (25 - i), // dense order is the reverse of the file order
    });
  }
  // 5 chunks of one file (>3 per file): L1 keeps 3, L4 keeps 2.
  for (let j = 1; j <= 5; j++) {
    out.push({ file: "big/big.md", type: "lesson", text: `alpha alpha alpha big${j} marker${j} ${"pad ".repeat(j)}`, theta: 0.01 * j });
  }
  // Near-duplicate texts: identical first 180 chars, different files.
  const prefix = ("alpha near duplicate sentence about the zebra migration in the spring season " + "x ".repeat(60)).slice(0, 190);
  out.push({ file: "dup/a.md", type: "decision", text: prefix + " tail-a", theta: 0.31 });
  out.push({ file: "dup/b.md", type: "decision", text: prefix + " tail-b", theta: 0.32 });
  // Semantic-only chunks (no "alpha"): closest to the query vector.
  for (let j = 1; j <= 4; j++) out.push({ file: `sem/s${j}.md`, type: "note", text: `zebra semantic only ${j}`, theta: 0.001 * j });
  // Entity file (section != NULL): cap 3 in layer 4.
  out.push({ file: "entity/e.md", type: "note", text: "alpha entity frontmatter", theta: 0.4, section: "frontmatter" });
  out.push({ file: "entity/e.md", type: "note", text: "alpha entity compiled alpha", theta: 0.41, section: "compiled" });
  out.push({ file: "entity/e.md", type: "note", text: "alpha entity timeline", theta: 0.42, section: "timeline" });
  // Two ids under ONE fusion key (same file, same first 50 chars): the fusion merges them.
  const shared = "alpha merge key shared prefix of exactly fifty chars";
  out.push({ file: "merge/mm.md", type: "note", text: `${shared} first tail alpha`, theta: 0.5 });
  out.push({ file: "merge/mm.md", type: "note", text: `${shared} second tail`, theta: 0.51 });
  return out;
}

/** Builds the store and installs the fake embedder (every query embeds to QUERY_VEC). */
export async function buildFixture(opts: { withVectors?: boolean } = {}): Promise<number[]> {
  const withVectors = opts.withVectors ?? true;
  const { getDb } = await import("../db.js");
  const embed = await import("../embed.js");
  const db = getDb();
  embed.ensureVecTable(db);
  const ins = db.prepare(
    `INSERT INTO chunks (source_file, chunk_type, chunk_text, section, section_boost, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '2020-01-01 00:00:00', '2020-01-01 00:00:00')`,
  );
  const ids: number[] = [];
  for (const c of fixtureChunks()) {
    const sec = c.section ?? null;
    const id = Number(ins.run(c.file, c.type, c.text, sec, sec ? 1.0 : null).lastInsertRowid);
    ids.push(id);
    if (withVectors && c.theta !== null) embed.upsertEmbedding(db, id, unit(c.theta));
  }
  embed.__setEmbedForTests(async () => QUERY_VEC);
  return ids;
}

export interface ProjectedResult { id: number | undefined; score: number; match_type: string | undefined; source_file: string; chunk_type: string }

export const project = (rs: Array<{ id?: number; score: number; match_type?: string; source_file: string; chunk_type: string }>): ProjectedResult[] =>
  rs.map((r) => ({ id: r.id, score: r.score, match_type: r.match_type, source_file: r.source_file, chunk_type: r.chunk_type }));

export const PARITY_QUERIES = ["alpha", "alpha zebra", "zebra", "alpha near duplicate"];
export const PARITY_LIMITS = [3, 5, 10, 15];
