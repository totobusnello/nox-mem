import { createHash } from "crypto";
import { getDb } from "./db.js";
import { TIER_BOOST } from "./tier-manager.js";
import { expandQuery } from "./search-expansion.js";
import { dedupe } from "./search-dedup.js";
import {
  ftsCandidates, rrfParams, dedupSkip, clampKnnK, fusionKeyMode, searchTracePath, effectiveNoxEnv, appendTrace,
  type FtsLegTrace, type DenseLegTrace, type DedupTrace, type LegState,
} from "./search-switches.js";
import { calculateSalience, calculateSalienceLegacy, getSalienceMode } from "./salience.js";
import { rerankByTemporalProximity, logTemporalProbe, temporalQueryKind } from "./temporal-retrieval.js";
import { countQueryEntities } from "./query-entity-count.js";
import { buildTemporalClause, type TemporalFilter } from "./lib/dates.js";

export type { TemporalFilter } from "./lib/dates.js";

// ─── Boost configuration (Fase 1.7a + A-boost-stack-wiring 2026-05-19) ────────
//
// G3 ablation (PR #146, 2026-05-19) proved every boost below was INERT in the
// deployed search.ts: section_boost / pain / source_type maps never matched
// the live corpus keys, and salience was observability-only. This module wires
// them up correctly for the first time.
//
// ## ADDITIVE pattern (CLAUDE.md rule #5)
//
// All boosts contribute a delta `(factor − 1)` into a single `boostSum`, then
// collapse via `score = baseScore * (1 + boostSum)`. Multiplicative stacking
// is forbidden — it amplifies tails super-linearly and caused incident v3.4.
//
// ## Env toggles (default: ALL boosts ACTIVE)
//
//   NOX_DISABLE_TYPE_BOOST=1         — disable BOOST_TYPES (chunk_type)
//   NOX_DISABLE_TIER_BOOST=1         — disable TIER_BOOST (tier column)
//   NOX_DISABLE_SOURCE_TYPE_BOOST=1  — disable SOURCE_TYPE_BOOST (source_type)
//   NOX_DISABLE_SECTION_BOOST=1      — disable SECTION_BOOST (section / section_boost)
//   NOX_DISABLE_RECENCY_BOOST=1      — disable 7-day recency window boost
//   NOX_SALIENCE_MODE=active         — apply salience delta (shadow=DEFAULT, off=ablation)
//
// Defaults preserve backwards-compat: if no env vars are set, the multiplicative
// path is replaced by the equivalent additive path. The `NOX_SALIENCE_MODE`
// default stays `shadow` per architectural shadow-discipline (paper §4).

const BOOST_TYPES = new Set(["decision", "lesson", "person", "project", "pending"]);

// Legacy multiplicative factors → additive deltas (factor − 1):
const TYPE_BOOST_DELTA_FTS = 1.0;        // was *2.0
const TYPE_BOOST_DELTA_SEMANTIC = 0.5;   // was *1.5
const RECENCY_BOOST_DELTA_FTS = 0.5;     // was *1.5
const RECENCY_BOOST_DELTA_SEMANTIC = 0.2; // was *1.2

// ── Source-attribution boost ──────────────────────────────────────────────────
//
// G3 audit (2026-05-19, n=68,995 chunks in prod): 98.48% NULL, 1.52% external.
// G5 V3 ablation A5 (2026-05-19) confirmed SOURCE_TYPE_BOOST inert because the
// only live key was `external` (1.5%) — A10 (full minus source_type) tied A8
// canonical at 0.6237, proving the map contributed 0%.
//
// G9 ablation (2026-05-20, g5.db prod n=69,495 chunks, n=100 queries) cravou
// que a calibração POST-backfill mantém o boost vivo PORÉM redundante com
// SECTION_BOOST em entity files (compiled/frontmatter/timeline):
//   A0 (no boosts)              = 0.4108
//   A5 (source_type only)       = 0.4693  → +14.2% vs A0 (boost LIVE)
//   A8 (full canonical)         = 0.5387
//   A10 (full minus source_type) = 0.5530 → +2.6% vs A8 (REDUNDÂNCIA)
//
// Resolution (PR #180 Option 1): Hard Mutex — `sourceTypeDelta` retorna 0
// quando o chunk já tem `section` populado (sinal mais granular ganha). Spec:
// `specs/2026-05-20-mutual-exclusion-section-source-type.md`. Rollback rápido
// via env `NOX_DISABLE_MUTEX_SECTION_SOURCE_TYPE=1` (reverte ao pré-mutex).
//
// Post-backfill state (2026-05-19, audit_id=118, via PR #151):
//   note          ~31000  (~46%) — generic .md catch-all
//   personal-doc  ~23000  (~34%) — faturamento, contratos, planilhas
//   ocr-cache     ~11000  (~16%) — scan artifacts, low signal
//   entity            749  (1.10%) — curated entity files (compiled/frontmatter/timeline)
//   project-doc       560  (0.82%) — project planning docs
//   session          small         — Cipher/Atlas/Boris/etc session checkpoints
//   skill            small         — Claude Code skill defs
//   command          small         — slash command defs
//   lesson           small         — retrospective lessons learned
//   legal-template   small         — disputes/contracts templates
//   external         1046  (1.52%) — preserved (web/external content)
//   other            residual      — unclassified fallback
//
// Calibration rationale (signal-to-noise × curation):
//   2.0    entity        — highest curation, hand-authored truth
//   1.8    lesson        — distilled retrospective, dense signal/token
//   1.5    skill         — Claude Code skill definitions (curated)
//   1.4    project-doc   — project planning (curated, scoped)
//   1.4    command       — slash command defs (curated)
//   1.3    legal-template — legal templates (curated, low-volume)
//   1.2    personal-doc  — faturamento/contratos (relevant, heterogeneous)
//   1.0    session       — checkpoints (mixed signal)
//   1.0    note          — generic .md baseline
//   0.8    external      — web/external slight penalty (preserved)
//   0.7    other         — unclassified fallback penalty
//   0.7    ocr-cache     — scan artifacts, low signal-per-token (conservative)
//
// `ocr-cache` deliberately set to 0.7 (NOT 0.5 as a first instinct would
// suggest) per PR #154 code-review MEDIUM: ocr-cache is 16% of corpus and we
// have NO empirical evidence (pre-deploy) that −0.5 is safe in the live mix —
// a deeper penalty risks demoting golden hits backed by faturamento PDFs that
// fell through to OCR. Treat 0.7 as the conservative landing; a G6 ablation
// (post next eval cycle) can tighten to 0.5 if it proves net-positive on
// goldens. Same defensive posture as tier_boost default-off (PR #150).
//
// Forward-compat: `user_statement` retained — legitimate ingest path that
// hasn't landed yet (planning doc lineage). `compiled` / `timeline` removed
// from this map (2026-05-20, code-review LOW #2) — those are V10 `section`
// column values, NOT source_type values; keeping them here was confusing
// and they're already covered by SECTION_BOOST below.
const SOURCE_TYPE_BOOST: Record<string, number> = {
  // Active keys (post-backfill 2026-05-19)
  entity: 2.0,
  lesson: 1.8,
  skill: 1.5,
  "project-doc": 1.4,
  command: 1.4,
  "legal-template": 1.3,
  "personal-doc": 1.2,
  session: 1.0,
  note: 1.0,
  external: 0.8,
  other: 0.7,
  "ocr-cache": 0.7,
  // Forward-compat (ingest path planned but not landed):
  user_statement: 2.0,
};

// ── Section boost (V10 schema, populated by ingestEntityFile) ─────────────────
//
// Audited 2026-05-19 (per WIP stash inspection):
//   NULL:        68,246 (legacy non-entity chunks)
//   timeline:    383
//   frontmatter: 183
//   compiled:    183
const SECTION_BOOST: Record<string, number> = {
  compiled: 2.0,    // truth section of an entity file (high signal)
  frontmatter: 1.5, // YAML metadata (medium signal)
  timeline: 0.8,    // event log (lower signal per token)
};

// Module-load env flag snapshot (avoids per-chunk process.env read).
const DISABLE_TYPE_BOOST = process.env.NOX_DISABLE_TYPE_BOOST === "1";
// tier_boost DEFAULT DISABLED per G4 ablation (2026-05-19):
//   A6 (tier only) = 0.4616 nDCG@10 < A0 (no boosts) = 0.4817.
// Core chunks (3.96% of corpus, memory-system internals) over-promote and push
// golden hits down. Opt-in via NOX_ENABLE_TIER_BOOST=1; legacy
// NOX_DISABLE_TIER_BOOST=1 honored as redundant (preserves back-compat).
// See docs/audits/2026-05-19-salience-distribution-audit.md.
const DISABLE_TIER_BOOST =
  process.env.NOX_DISABLE_TIER_BOOST === "1" ||
  process.env.NOX_ENABLE_TIER_BOOST !== "1";
const DISABLE_SOURCE_TYPE_BOOST = process.env.NOX_DISABLE_SOURCE_TYPE_BOOST === "1";
const DISABLE_SECTION_BOOST = process.env.NOX_DISABLE_SECTION_BOOST === "1";
const DISABLE_RECENCY_BOOST = process.env.NOX_DISABLE_RECENCY_BOOST === "1";
// G9 mutex: default ON. Set `NOX_DISABLE_MUTEX_SECTION_SOURCE_TYPE=1` to revert
// to pre-mutex behaviour (both `sectionDelta` and `sourceTypeDelta` accumulate
// on entity-compiled/frontmatter/timeline chunks — known redundant per G9).
const DISABLE_MUTEX_SECTION_SOURCE_TYPE =
  process.env.NOX_DISABLE_MUTEX_SECTION_SOURCE_TYPE === "1";

// G10d conditional mutex: mutex is gated on query entity count.
//
// Evidence (G10b/G10c audits 2026-05-21):
//   single-hop:  +8.22% nDCG (mutex helps — removes double-boost on gold)
//   multi-hop:   −3.95% nDCG (mutex hurts — removes chain-traversal signal)
//   style-agnostic (NL −3.91%, keyword −3.99%)
//
// Conditional logic:
//   queryEntityCount ≤ MUTEX_QUERY_ENTITY_THRESHOLD (default 1) → mutex active
//   queryEntityCount >  threshold                               → mutex disabled
//
// Rollback:
//   Tier 1 — NOX_DISABLE_CONDITIONAL_MUTEX=1 → hard mutex always-on (G10)
//   Tier 2 — NOX_DISABLE_MUTEX_SECTION_SOURCE_TYPE=1 → no mutex at all (pre-G9)
//
// Spec: specs/2026-05-21-G10d-conditional-mutex-by-query-entities.md

/** Mutex threshold: entity count AT OR BELOW this value → mutex active. Default 1. */
const MUTEX_QUERY_ENTITY_THRESHOLD = Number.parseInt(
  process.env.NOX_MUTEX_QUERY_ENTITY_THRESHOLD ?? "1",
  10,
);

/** When true, reverts to hard mutex always-on (G10 behaviour, ignores entity count). */
const DISABLE_CONDITIONAL_MUTEX =
  process.env.NOX_DISABLE_CONDITIONAL_MUTEX === "1";

// ─── Per-boost delta helpers ──────────────────────────────────────────────────

function tierDelta(tier: string | null | undefined): number {
  if (DISABLE_TIER_BOOST) return 0;
  const t = (tier ?? "peripheral") as keyof typeof TIER_BOOST;
  const f = TIER_BOOST[t] ?? 1.0;
  return f - 1.0;
}

function sourceTypeDelta(
  sourceType: string | null | undefined,
  section: string | null | undefined,
  queryEntityCount: number = 0, // G10d: default 0 preserves pre-G10d call sites
): number {
  if (DISABLE_SOURCE_TYPE_BOOST || !sourceType) return 0;

  // HARD MUTEX (G9 evidence — spec PR #180 Option 1):
  // Se o chunk já tem section_boost ativo (sinal mais granular), pula
  // source_type_boost pra evitar double-boost em entity files.
  //
  // G10d CONDITIONAL LAYER: mutex applies only when queryEntityCount ≤ threshold.
  // Multi-entity queries (≥2 entities) disable mutex to preserve chain traversal.
  //   - DISABLE_CONDITIONAL_MUTEX=true → ignores entity count, hard mutex always-on
  //   - queryEntityCount > MUTEX_QUERY_ENTITY_THRESHOLD → mutex bypassed
  //   - queryEntityCount ≤ MUTEX_QUERY_ENTITY_THRESHOLD → mutex active (current G10)
  //
  // Rollback: NOX_DISABLE_MUTEX_SECTION_SOURCE_TYPE=1 bypasses the entire mutex.
  // Spec: specs/2026-05-21-G10d-conditional-mutex-by-query-entities.md §4 Step 2.
  const mutexShouldApply =
    !DISABLE_MUTEX_SECTION_SOURCE_TYPE &&
    !DISABLE_SECTION_BOOST &&
    section != null &&
    SECTION_BOOST[section] !== undefined;

  if (mutexShouldApply) {
    // G10d conditional: skip mutex when multi-entity query (unless conditional disabled)
    const conditionalAllowsPass =
      !DISABLE_CONDITIONAL_MUTEX && queryEntityCount > MUTEX_QUERY_ENTITY_THRESHOLD;

    if (!conditionalAllowsPass) {
      return 0; // mutex active
    }
    // else: fall through — multi-entity query, mutex disabled
  }

  const f = SOURCE_TYPE_BOOST[sourceType] ?? 1.0;
  return f - 1.0;
}

function sectionDelta(
  section: string | null | undefined,
  sectionBoostCol: number | null | undefined,
): number {
  if (DISABLE_SECTION_BOOST) return 0;
  // Canonical: map by section name (forward-stable across new schemas).
  if (section && SECTION_BOOST[section] !== undefined) {
    return SECTION_BOOST[section]! - 1.0;
  }
  // Fallback: trust the section_boost column the ingester wrote
  // (lets forward-compat fields work without touching this map).
  if (
    sectionBoostCol !== null &&
    sectionBoostCol !== undefined &&
    Number.isFinite(sectionBoostCol)
  ) {
    return sectionBoostCol - 1.0;
  }
  return 0;
}

interface SalienceChunkInput {
  chunk_type?: string | null;
  source_type?: string | null;
  tier?: string | null;
  pain?: number | null;
  importance?: number | null;
  retention_days?: number | null;
  source_date?: string | null;
  created_at?: string | null;
  last_accessed_at?: string | null;
  access_count?: number | null;
}

// ─── Salience observability probes (MEDIUM #4 + #5, PR #150 review) ───────────
//
// Two opt-in env-gated probes that log salience telemetry WITHOUT affecting
// ranking. Both write JSON lines to stderr; downstream telemetry collector
// (per /api/health pipeline, CLAUDE.md §5) is expected to ingest these.
//
//   NOX_SALIENCE_SHADOW_LOG=1   — log v2 salience computed in shadow mode
//   NOX_SALIENCE_AB_SHADOW=1    — log (v2, legacy, delta) per chunk for
//                                 A/B comparison without flipping to active
//
// These never throw — observability must not derail search.

function shadowProbeSalience(s: number, chunkId: number | undefined): void {
  if (process.env.NOX_SALIENCE_SHADOW_LOG !== "1") return;
  try {
    process.stderr.write(
      JSON.stringify({ type: "shadow_salience", chunk_id: chunkId, salience: s, ts: Date.now() }) + "\n",
    );
  } catch {
    /* observability must not throw */
  }
}

function abShadowProbe(sV2: number, sLegacy: number, chunkId: number | undefined): void {
  if (process.env.NOX_SALIENCE_AB_SHADOW !== "1") return;
  try {
    process.stderr.write(
      JSON.stringify({
        type: "ab_salience",
        chunk_id: chunkId,
        v2: sV2,
        legacy: sLegacy,
        delta: sV2 - sLegacy,
        ts: Date.now(),
      }) + "\n",
    );
  } catch {
    /* observability must not throw */
  }
}

function salienceDelta(chunk: SalienceChunkInput, chunkId?: number): number {
  const mode = getSalienceMode();

  // Shadow probe: compute v2 even in shadow mode for telemetry,
  // but return 0 (no ranking effect).
  if (mode === "shadow") {
    try {
      shadowProbeSalience(calculateSalience(chunk), chunkId);
    } catch {
      /* probe must not throw */
    }
  }

  // A/B sentinel: opt-in dual-formula logging regardless of mode.
  // Cheap (2 pure-fn calls); skipped entirely when env flag absent.
  if (process.env.NOX_SALIENCE_AB_SHADOW === "1") {
    try {
      const sV2 = calculateSalience(chunk);
      const sLegacy = calculateSalienceLegacy(chunk);
      abShadowProbe(sV2, sLegacy, chunkId);
    } catch {
      /* probe must not throw */
    }
  }

  if (mode !== "active") return 0;
  const s = calculateSalience(chunk);
  // Neutral baseline 0.5: salience=0.5 → no net effect; salience=1.0 → +0.5;
  // salience=0 → −0.5. Bounded delta keeps multi-stack stacking sane.
  return s - 0.5;
}

// ─── Public result shape (extended with boost-stack diagnostics) ──────────────

export interface SearchResult {
  id?: number;
  score: number;
  source_file: string;
  chunk_type: string;
  chunk_text: string;
  source_date: string | null;
  tier?: string;
  section?: string | null;
  pain?: number | null;
  importance?: number | null;
  source_type?: string | null;
  match_type?: "fts" | "semantic" | "hybrid";
}

// ─── FTS5 search (keyword) ────────────────────────────────────────────────────

interface FtsRow {
  id: number;
  source_file: string;
  chunk_type: string;
  chunk_text: string;
  source_date: string | null;
  rank: number;
  tier: string | null;
  source_type: string | null;
  section: string | null;
  section_boost: number | null;
  pain: number | null;
  importance: number | null;
  retention_days: number | null;
  created_at: string | null;
  last_accessed_at: string | null;
  access_count: number | null;
}

/**
 * Increment access_count + last_accessed_at for the given chunk ids.
 * `enabled=false` skips the write entirely — used by healthchecks / the
 * semantic canary so automated probes don't inflate salience.
 * D1 fix (2026-06-07): the canary ran /api/search 2×/h and, via searchHybrid,
 * bumped access_count of its top-N candidates every cycle → feedback loop that
 * pinned a handful of chunks at the top of every priming brief.
 */
function recordAccess(
  db: ReturnType<typeof getDb>,
  ids: Array<number | undefined>,
  enabled: boolean,
): void {
  if (!enabled) return;
  const valid = ids.filter((x): x is number => Boolean(x));
  if (valid.length === 0) return;
  const ts = new Date().toISOString();
  const placeholders = valid.map(() => "?").join(",");
  db.prepare(
    `UPDATE chunks SET access_count = access_count + 1, last_accessed_at = ? WHERE id IN (${placeholders})`,
  ).run(ts, ...valid);
}

/**
 * One access for each distinct id (missing ids skipped), for a caller that searched with
 * `caller.deferAccess` and keeps only part of what searchHybrid returned.
 */
export function recordAccessForIds(ids: Array<number | undefined>): void {
  recordAccess(getDb(), [...new Set(ids)], true);
}

/** The ids searchHybrid returns, each once, in order; results without an id are skipped. */
function finalAccessIds(final: Array<{ id?: number }>): number[] {
  const seen = new Set<number>();
  for (const r of final) if (typeof r.id === "number") seen.add(r.id);
  return [...seen];
}

// ─── FTS5 OR fallback (keyless installs) ─────────────────────────────────────
//
// FTS5 reads a space-separated query as an AND of every term, so a natural
// language question ("when was the zebra migration") matches nothing unless
// every filler word is in the chunk. With embeddings the semantic branch covers
// that; without a key it does not. When — and only when — the AND query returns
// zero rows, search() retries with an OR of the content terms.
//
// Gate NOX_FTS_OR_FALLBACK: "on" always, "off" never, unset/"auto" only when the
// RESOLVED embedding provider has no key (production has one ⇒ unchanged there).
// Read at call time, never frozen at import, so it stays testable in-process.

const FTS_STOPWORDS: ReadonlySet<string> = new Set([
  // EN
  "the", "a", "an", "of", "to", "in", "on", "at", "for", "is", "was", "are", "were",
  "be", "been", "do", "does", "did", "what", "when", "where", "who", "why", "how",
  "which", "that", "this", "with", "from", "and", "or", "not",
  // PT
  "o", "a", "os", "as", "um", "uma", "de", "do", "da", "dos", "das", "em", "no", "na",
  "nos", "nas", "para", "por", "com", "que", "qual", "quando", "onde", "quem", "como",
  "se", "é", "foi", "são", "era", "ser", "e", "ou", "não",
]);

export function ftsOrFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (env.NOX_FTS_OR_FALLBACK ?? "auto").trim().toLowerCase();
  if (mode === "on") return true;
  if (mode === "off") return false;
  return !hasResolvedEmbeddingKey(env);
}

/**
 * True when the embedding provider that selectEmbeddingProvider() would resolve
 * (NOX_EMBEDDING_PROVIDER, alias NOX_EMBED_PROVIDER, default "gemini") has the
 * key it needs. Only THAT provider's key counts: a stray OPENAI_API_KEY in the
 * shell of someone on the default gemini provider must not switch the fallback
 * off, because search would then have neither embeddings nor OR. "voyage" is a
 * stub that cannot embed and unknown names throw, so neither has a usable key.
 * Key names mirror src/providers/index.ts.
 */
function hasResolvedEmbeddingKey(env: NodeJS.ProcessEnv): boolean {
  const provider = (env.NOX_EMBEDDING_PROVIDER || env.NOX_EMBED_PROVIDER || "gemini").trim().toLowerCase();
  const generic = env.NOX_EMBEDDING_API_KEY || env.NOX_EMBED_API_KEY;
  switch (provider) {
    case "gemini":
      return Boolean(generic || env.GEMINI_API_KEY);
    case "openai":
      return Boolean(generic || env.OPENAI_API_KEY);
    default:
      return false;
  }
}

/** OR expression of the non-stopword terms, each double-quoted; null if none is left. */
export function buildFtsOrQuery(sanitized: string): string | null {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of sanitized.split(/\s+/)) {
    const t = raw.toLowerCase();
    if (!t || FTS_STOPWORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    terms.push(`"${raw.replace(/"/g, '""')}"`);
  }
  return terms.length > 0 ? terms.join(" OR ") : null;
}

/**
 * How searchHybrid queries its FTS leg. "or" (default since 3.11.3): the OR expression of the
 * content terms (buildFtsOrQuery). "and": the sanitized question as is, which FTS5 ANDs, so every
 * word of a natural-language question, fillers included, must occur in the chunk (3.11.2
 * behaviour). With AND the FTS leg returned chunks the semantic leg almost never returned: on the
 * IP&M revision benchmark 2,423 of 2,482 fused top results came from one list only, and the
 * hybrid search was in effect semantic-only (memoria-nox, protocol v2 §11). Rollback:
 * NOX_HYBRID_FTS_QUERY=and.
 */
export function hybridFtsQueryMode(env: NodeJS.ProcessEnv = process.env): "or" | "and" {
  return (env.NOX_HYBRID_FTS_QUERY ?? "or").trim().toLowerCase() === "and" ? "and" : "or";
}

export interface FtsSearchOptions {
  /** "or": query FTS5 with buildFtsOrQuery() directly (no AND attempt). Default: AND, then the OR fallback rule. */
  ftsQuery?: "and" | "or";
  /** NOX_SEARCH_TRACE: filled in by search() when set; never changes the result. */
  trace?: FtsLegTrace;
}

/** Fresh FTS-leg trace record. */
function newFtsTrace(query: string): FtsLegTrace {
  return { query, states: [], notes: [], attempts: [], candidates: [], returned: [] };
}

export function search(
  query: string,
  limit: number = 5,
  trackAccess: boolean = true,
  filter?: TemporalFilter,
  opts: FtsSearchOptions = {},
): SearchResult[] {
  const db = getDb();
  const sanitized = query.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  const tr = opts.trace;
  if (!sanitized) {
    if (tr) { tr.states.push("zero_matches"); tr.notes.push("empty_sanitized_query"); }
    return [];
  }

  // G10d: compute entity count once per query (amortised via cache, <1ms hot path).
  const { count: queryEntityCount } = countQueryEntities(query, db);

  // NOX_FTS_CANDIDATES (default 20): size of the FTS candidate list. Read at call time.
  const ftsLimit = ftsCandidates();

  // P3 temporal filter: hard SQL pre-filter, applied before LIMIT so the 20
  // candidates are drawn from the allowed window. Never a ranking term.
  // Without a filter the statement is byte-identical to the unfiltered one.
  const temporal = buildTemporalClause(filter);

  const runFts = (match: string): FtsRow[] => {
    const att: { match: string; params: unknown[]; limit: number; rows: number; error?: string } | null =
      tr ? { match, params: [match, ...(temporal?.params ?? [])], limit: ftsLimit, rows: 0 } : null;
    if (att) tr!.attempts.push(att);
    try {
      const out = runFtsSql(match);
      if (att) att.rows = out.length;
      return out;
    } catch (e) {
      if (att) att.error = (e as Error).message;
      throw e;
    }
  };
  const runFtsSql = (match: string): FtsRow[] =>
    db.prepare(`
      SELECT c.id, c.source_file, c.chunk_type, c.chunk_text, c.source_date,
             c.tier, c.source_type, c.section, c.section_boost,
             c.pain, c.importance, c.retention_days, c.created_at, c.last_accessed_at,
             c.access_count,
             bm25(chunks_fts, 1.0, 0.5, 0.5) as rank
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.rowid
      WHERE chunks_fts MATCH ?${temporal ? ` AND ${temporal.sql}` : ""}
      ORDER BY rank LIMIT ${ftsLimit}
    `).all(match, ...(temporal?.params ?? [])) as FtsRow[];

  let rows: FtsRow[];
  const orFirst = opts.ftsQuery === "or" ? buildFtsOrQuery(sanitized) : null;
  try {
    rows = runFts(orFirst ?? sanitized);
  } catch {
    if (tr) { tr.states.push("sql_error"); tr.notes.push(tr.attempts[tr.attempts.length - 1]?.error ?? "sql_error"); }
    return [];
  }

  // OR fallback: only when the AND query found nothing, so an existing result
  // set is never reordered or extended. Same temporal fragment and params.
  if (rows.length === 0 && !orFirst && ftsOrFallbackEnabled()) {
    const orQuery = buildFtsOrQuery(sanitized);
    if (orQuery) {
      try {
        rows = runFts(orQuery);
      } catch {
        if (tr) { tr.states.push("sql_error"); tr.notes.push(tr.attempts[tr.attempts.length - 1]?.error ?? "sql_error"); }
        return [];
      }
      if (tr) { tr.states.push("fallback"); tr.notes.push("or_fallback_after_empty_and"); }
    }
  }

  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
    .toISOString().split("T")[0]!;

  const scored = rows.map((row) => {
    const baseScore = Math.abs(row.rank);
    let boostSum = 0;

    if (!DISABLE_TYPE_BOOST && BOOST_TYPES.has(row.chunk_type)) {
      boostSum += TYPE_BOOST_DELTA_FTS;
    }
    if (!DISABLE_RECENCY_BOOST && row.source_date && row.source_date >= sevenDaysAgo) {
      boostSum += RECENCY_BOOST_DELTA_FTS;
    }
    boostSum += tierDelta(row.tier);
    boostSum += sourceTypeDelta(row.source_type, row.section, queryEntityCount);
    boostSum += sectionDelta(row.section, row.section_boost);
    boostSum += salienceDelta(row, row.id);

    const score = baseScore * (1 + boostSum);

    return {
      id: row.id,
      score: Math.round(score * 100) / 100,
      source_file: row.source_file,
      chunk_type: row.chunk_type,
      chunk_text: row.chunk_text,
      source_date: row.source_date,
      tier: row.tier ?? "peripheral",
      section: row.section,
      pain: row.pain,
      importance: row.importance,
      source_type: row.source_type,
      match_type: "fts" as const,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const results = scored.slice(0, limit);

  if (tr) {
    const rankById = new Map(rows.map((r) => [r.id, r.rank] as const));
    tr.candidates = scored.map((r) => ({ id: r.id, bm25: rankById.get(r.id) as number, score: r.score }));
    tr.returned = results.map((r) => r.id);
    tr.states.push(rows.length === 0 ? "zero_matches" : "ran");
  }

  // Track access (skipped when trackAccess=false, e.g. healthchecks/canary)
  recordAccess(db, results.map((r) => r.id), trackAccess);

  return results;
}

// ─── Semantic search (vector) ─────────────────────────────────────────────────

interface BoostRow {
  id: number;
  tier: string | null;
  source_type: string | null;
  section: string | null;
  section_boost: number | null;
  pain: number | null;
  importance: number | null;
  retention_days: number | null;
  created_at: string | null;
  last_accessed_at: string | null;
  access_count: number | null;
  chunk_type: string;
}

export async function searchSemantic(
  query: string,
  limit: number = 5,
  trackAccess: boolean = true,
  filter?: TemporalFilter,
  /** NOX_SEARCH_TRACE: filled in when set; never changes the result. */
  trace?: DenseLegTrace,
): Promise<SearchResult[]> {
  const temporal = buildTemporalClause(filter);
  if (trace) { trace.query = query; }
  try {
    const { embedText, semanticSearch, ensureVecTable, countEmbedded, queryEmbedTimeoutMs } = await import("./embed.js");
    const db = getDb();
    ensureVecTable(db);

    // Check if index has any embeddings
    const vecCount = countEmbedded(db);
    if (vecCount === 0) {
      console.error("[WARN] Vector index empty — run 'nox-mem vectorize' first. Falling back to FTS5.");
      if (trace) {
        trace.states.push("fallback");
        trace.notes.push("vector_index_empty");
        trace.fallbackFts = { query, states: [], notes: [], attempts: [], candidates: [], returned: [] };
      }
      return search(query, limit, trackAccess, filter, trace ? { trace: trace.fallbackFts } : {});
    }

    // G10d: compute entity count once per query (shared cache with FTS path).
    const { count: queryEntityCount } = countQueryEntities(query, db);

    // Bounded: a slow provider falls back to FTS5 through the catch below.
    const queryEmbedding = await embedText(query, { timeoutMs: queryEmbedTimeoutMs() });
    // vec0 KNN cannot take a WHERE on chunk columns, so the temporal filter is
    // applied to the KNN candidates. Over-fetch when filtering, otherwise a
    // narrow window would leave the top-k almost empty.
    // Capped: the candidate ids go into an IN (...) list, and an uncapped
    // `?limit=5000` would ask for 100k bound variables (SQLite max 32766).
    const knnK = temporal ? Math.max(limit * 2, Math.min(Math.max(limit * 20, 200), 2000)) : limit * 2;
    const usedK = clampKnnK(knnK);
    if (trace) {
      trace.k = usedK;
      if (usedK !== knnK) trace.kClamp = { requested: knnK, used: usedK };
    }
    let rows = semanticSearch(db, queryEmbedding, usedK);

    if (temporal && rows.length > 0) {
      const ids = rows.map((r) => r.chunk_id).filter(Boolean);
      const allowed = new Set(
        (db.prepare(
          `SELECT c.id FROM chunks c WHERE c.id IN (${ids.map(() => "?").join(",")}) AND ${temporal.sql}`,
        ).all(...ids, ...temporal.params) as Array<{ id: number }>).map((r) => r.id),
      );
      rows = rows.filter((r) => allowed.has(r.chunk_id)).slice(0, limit * 2);
    }

    if (rows.length === 0) {
      if (trace) trace.states.push("zero_matches");
      return [];
    }

    // Fetch boost-stack columns in one shot.
    const chunkIds = rows.map((r) => r.chunk_id).filter(Boolean);
    const boostMap = new Map<number, BoostRow>();
    if (chunkIds.length > 0) {
      const placeholders = chunkIds.map(() => "?").join(",");
      const boostRows = db.prepare(`
        SELECT id, tier, source_type, section, section_boost,
               pain, importance, retention_days, created_at, last_accessed_at,
               access_count, chunk_type
        FROM chunks WHERE id IN (${placeholders})
      `).all(...chunkIds) as BoostRow[];
      for (const br of boostRows) boostMap.set(br.id, br);
    }

    const maxDist = Math.max(...rows.map((r) => r.distance));
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
      .toISOString().split("T")[0]!;

    const scored = rows.map((row) => {
      const baseScore = maxDist > 0 ? (1 - row.distance / maxDist) * 10 : 10;
      const info = row.chunk_id ? boostMap.get(row.chunk_id) : undefined;
      let boostSum = 0;

      if (!DISABLE_TYPE_BOOST && BOOST_TYPES.has(row.chunk_type)) {
        boostSum += TYPE_BOOST_DELTA_SEMANTIC;
      }
      if (!DISABLE_RECENCY_BOOST && row.source_date && row.source_date >= sevenDaysAgo) {
        boostSum += RECENCY_BOOST_DELTA_SEMANTIC;
      }
      boostSum += tierDelta(info?.tier);
      boostSum += sourceTypeDelta(info?.source_type, info?.section, queryEntityCount);
      boostSum += sectionDelta(info?.section, info?.section_boost);
      if (info) {
        boostSum += salienceDelta({
          chunk_type: info.chunk_type,
          source_type: info.source_type,
          tier: info.tier,
          pain: info.pain,
          importance: info.importance,
          retention_days: info.retention_days,
          created_at: info.created_at,
          last_accessed_at: info.last_accessed_at,
          access_count: info.access_count,
          source_date: row.source_date,
        }, info.id);
      }

      const score = baseScore * (1 + boostSum);
      const tier = (info?.tier ?? "peripheral") as keyof typeof TIER_BOOST;

      return {
        id: row.chunk_id,
        score: Math.round(score * 100) / 100,
        source_file: row.source_file,
        chunk_type: row.chunk_type,
        chunk_text: row.chunk_text,
        source_date: row.source_date,
        tier: tier,
        section: info?.section ?? null,
        pain: info?.pain ?? null,
        importance: info?.importance ?? null,
        source_type: info?.source_type ?? null,
        match_type: "semantic" as const,
      };
    });

    scored.sort((a, b) => b.score - a.score);
    const semResults = scored.slice(0, limit);

    if (trace) {
      const distById = new Map(rows.map((r) => [r.chunk_id, r.distance] as const));
      trace.candidates = scored.map((r) => ({ id: r.id, distance: distById.get(r.id) as number, score: r.score }));
      trace.returned = semResults.map((r) => r.id);
      trace.states.push("ran");
    }

    // Track access (skipped when trackAccess=false, e.g. healthchecks/canary)
    recordAccess(db, semResults.map((r) => r.id), trackAccess);

    return semResults;
  } catch (err) {
    // Fallback to FTS if vector index not ready
    console.error("[WARN] Semantic search failed, falling back to FTS:", (err as Error).message);
    if (trace) {
      trace.states.push("fallback");
      trace.notes.push(`semantic_error: ${(err as Error).message}`);
      trace.fallbackFts = { query, states: [], notes: [], attempts: [], candidates: [], returned: [] };
    }
    return search(query, limit, trackAccess, filter, trace ? { trace: trace.fallbackFts } : {});
  }
}

// ─── Hybrid search (FTS5 + semantic, expanded, RRF-fused, deduped) ───────────

function rrfScore(rank: number, k = 60): number {
  return 1 / (k + rank + 1);
}

/**
 * Who searched, for `search_telemetry.requesting_agent` (schema v20).
 *
 * Format `<surface>:<agent>`: `http:nox`, `mcp:unknown`, `cli:unknown`. A search
 * with `trackAccess=false` (the marker health probes and canaries already use)
 * becomes `probe:<agent>`. Never NULL: NULL is indistinguishable from "column
 * without a writer". The agent name can come from an HTTP header, so only
 * `[a-z0-9_.-]{1,40}` passes; anything else becomes `invalid`.
 *
 * The agent comes from the `X-Agent-Name` header (HTTP) or `NOX_AGENT_NAME`
 * (every surface).
 *
 * `deferAccess`: the caller cuts what `searchHybrid` returns and records access
 * itself, only on what it delivers (`recordAccessForIds`). The telemetry label
 * does not change: `trackAccess=false` would also leave `access_count` alone,
 * but it would label the search `probe:`. Used by answer, which searches topK*2
 * and keeps topK.
 */
export type SearchCaller = { surface?: string; agent?: string | null; deferAccess?: boolean };
export function telemetryCaller(caller: SearchCaller, trackAccess: boolean): string {
  const clean = (v: string | null | undefined, fallback: string): string => {
    const t = (v ?? "").trim().toLowerCase();
    if (!t) return fallback;
    return /^[a-z0-9_.-]{1,40}$/.test(t) ? t : "invalid";
  };
  const agent = clean(caller.agent, "unknown");
  return `${trackAccess ? clean(caller.surface, "unknown") : "probe"}:${agent}`;
}

function logTelemetry(
  query: string,
  variantsCount: number,
  resultsCount: number,
  hasSemantic: boolean,
  latencyMs: number,
  skipReason?: string,
  top?: SearchResult[],
  /** Already normalised by `telemetryCaller`. */
  requestingAgent?: string,
): void {
  try {
    const db = getDb();
    const hash = createHash("sha1").update(query).digest("hex").substring(0, 16);
    const words = query.trim().split(/\s+/).filter(Boolean).length;
    // `id` é opcional em SearchResult: filtrar ANTES de serializar, senão as duas
    // colunas ficam desalinhadas (um `undefined` vira `null` em `ids` mas o score
    // correspondente permanece em `scores`, e o par deixa de ser um par).
    const comId = (top ?? []).filter((r) => typeof r.id === "number");
    const ids = comId.length ? JSON.stringify(comId.map((r) => r.id)) : null;
    const scores = comId.length ? JSON.stringify(comId.map((r) => r.score)) : null;
    const agent = requestingAgent ?? telemetryCaller({}, true);
    const temporal = temporalQueryKind(query);
    db.prepare(
      `INSERT INTO search_telemetry (query_hash, query_words, variants_count, results_count, has_semantic, latency_ms, expansion_skipped_reason, top_chunk_ids, top_scores, requesting_agent, was_temporal_query)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(hash, words, variantsCount, resultsCount, hasSemantic ? 1 : 0, latencyMs, skipReason || null, ids, scores, agent, temporal);
  } catch {
    // telemetria nunca derruba a search
  }
}

export async function searchHybrid(
  query: string,
  limit: number = 5,
  trackAccess: boolean = true,
  filter?: TemporalFilter,
  caller: SearchCaller = {},
): Promise<SearchResult[]> {
  const t0 = Date.now();
  const perVariantLimit = limit * 2;

  // Research switches (3.11.5), read at call time. Defaults reproduce 3.11.4.
  const fusionKey = fusionKeyMode(); // unknown NOX_FUSION_KEY throws here too
  dedupSkip(); // an unknown NOX_DEDUP_SKIP token throws here, before any work starts
  const rrf = rrfParams();
  const tracePath = searchTracePath();
  const ftsTraces: FtsLegTrace[] = [];
  const denseTrace: DenseLegTrace | undefined = tracePath
    ? { query: query.trim(), states: [], notes: [], k: null, candidates: [], returned: [] }
    : undefined;
  const newFts = (q: string): FtsLegTrace | undefined => {
    if (!tracePath) return undefined;
    const t: FtsLegTrace = { query: q, states: [], notes: [], attempts: [], candidates: [], returned: [] };
    ftsTraces.push(t);
    return t;
  };

  // Kick off original-query searches IMMEDIATELY and expansion in parallel.
  // Total time = max(expansion + variantFTS, originalFTS+semantic) — does not block
  // the original search behind a 500-1500ms Gemini call.
  const ftsOpts: FtsSearchOptions = { ftsQuery: hybridFtsQueryMode() };
  const traced = (q: string): FtsSearchOptions => (tracePath ? { ...ftsOpts, trace: newFts(q) } : ftsOpts);
  //
  // Legs never record access. Each leg used to bump every one of its candidates (FTS limit*2,
  // dense limit*4, one FTS batch per expansion variant) before fusion, so a chunk in both legs got
  // +2 and a candidate the fusion dropped got +1, and `last_accessed_at` (read by salience recency)
  // moved with them. The FTS bump also landed before the dense leg read the counters, inside the
  // same search. Access is now recorded once, below, on the ids this function returns.
  const originalFtsPromise = Promise.resolve(search(query.trim(), perVariantLimit, false, filter, traced(query.trim())));
  const semPromise = searchSemantic(query.trim(), perVariantLimit * 2, false, filter, denseTrace);
  const expansionPromise = expandQuery(query);

  const expansion = await expansionPromise;
  const variants = expansion.variants;

  // Variants (excluding the original, which is already running) → FTS only.
  const extraVariantFtsPromises = variants.slice(1).map((v) => Promise.resolve(search(v, perVariantLimit, false, filter, traced(v))));

  const allBatches = await Promise.all([
    originalFtsPromise,
    ...extraVariantFtsPromises,
    semPromise,
  ]);

  // Fuse via RRF. Rank within EACH batch.
  const scoreMap = new Map<string, SearchResult & { rrfScore: number; saw_semantic: boolean }>();
  const fusionTrace = new Map<string, { ids: number[]; contributions: Array<{ list: string; rank: number; weight: number; rrf: number }> }>();
  const semanticBatchIdx = allBatches.length - 1; // last is the semantic batch

  allBatches.forEach((batch, batchIdx) => {
    const isSemanticBatch = batchIdx === semanticBatchIdx;
    batch.forEach((r, rank) => {
      const key = fusionKey === "id" && r.id !== undefined
        ? `id::${r.id}`
        : `${r.source_file}::${r.chunk_text.substring(0, 50)}`;
      const existing = scoreMap.get(key);
      const scoreInc = (isSemanticBatch ? rrf.wSem : rrf.wFts) * rrfScore(rank, rrf.k);
      if (tracePath) {
        let ft = fusionTrace.get(key);
        if (!ft) { ft = { ids: [], contributions: [] }; fusionTrace.set(key, ft); }
        if (r.id !== undefined && !ft.ids.includes(r.id)) ft.ids.push(r.id);
        ft.contributions.push({
          list: isSemanticBatch ? "dense" : batchIdx === 0 ? "fts:original" : `fts:variant${batchIdx}`,
          rank,
          weight: isSemanticBatch ? rrf.wSem : rrf.wFts,
          rrf: scoreInc,
        });
      }
      if (existing) {
        existing.rrfScore += scoreInc;
        existing.saw_semantic = existing.saw_semantic || isSemanticBatch;
        if (existing.saw_semantic && (existing.match_type === "fts" || isSemanticBatch)) {
          existing.match_type = isSemanticBatch && existing.match_type === "fts" ? "hybrid" : existing.match_type;
        }
      } else {
        scoreMap.set(key, {
          ...r,
          rrfScore: scoreInc,
          saw_semantic: isSemanticBatch,
          match_type: isSemanticBatch ? "semantic" : "fts",
        });
      }
    });
  });

  // Promote to hybrid any result touched by both fts and semantic batches
  for (const v of scoreMap.values()) {
    if (v.saw_semantic && v.match_type !== "semantic") v.match_type = "hybrid";
  }

  const sortedFused = Array.from(scoreMap.entries()).sort((a, b) => b[1].rrfScore - a[1].rrfScore);
  const preDedupCut = Math.max(limit * 3, 15);
  const preDedup = sortedFused
    .map(([, v]) => v)
    .slice(0, preDedupCut)
    .map(({ rrfScore: s, saw_semantic: _, ...r }) => ({ ...r, score: Math.round(s * 1000 * 100) / 100 }));

  const dedupTrace: DedupTrace | undefined = tracePath ? { layers: [], final: [] } : undefined;
  const final = dedupe(preDedup, limit, dedupTrace);

  // Once per search, only what is returned, each id once (skipped when trackAccess=false, and when
  // the caller cuts the results and records what it keeps itself: caller.deferAccess).
  recordAccess(getDb(), finalAccessIds(final), trackAccess && !caller.deferAccess);

  const hasSemantic = final.some((r) => r.match_type === "semantic" || r.match_type === "hybrid");
  logTelemetry(query, variants.length, final.length, hasSemantic, Date.now() - t0, expansion.reason, final, telemetryCaller(caller, trackAccess));

  if (tracePath) {
    appendTrace(tracePath, {
      query,
      limit,
      env: effectiveNoxEnv(),
      switches: { ftsCandidates: ftsCandidates(), dedupSkip: [...dedupSkip()], rrf },
      expansion: { variants, skipped: expansion.skipped, reason: expansion.reason ?? null },
      fts: ftsTraces,
      dense: denseTrace,
      fusion: {
        keys: sortedFused.map(([key, v]) => ({
          key,
          representativeId: v.id,
          mergedIds: fusionTrace.get(key)?.ids ?? [],
          contributions: fusionTrace.get(key)?.contributions ?? [],
          fused: v.rrfScore,
        })),
        order: sortedFused.map(([, v]) => v.id),
        preDedupCut,
        preDedupSize: preDedup.length,
        preDedupIds: preDedup.map((r) => r.id),
      },
      dedupe: dedupTrace,
      final: final.map((r) => r.id),
    });
  }

  // D49 Phase 1 — temporal proximity rerank, shadow-mode opt-in.
  // Only activates if NOX_TEMPORAL_PATH=shadow|active. In shadow mode the
  // module computes the would-be rerank report but does NOT mutate `final`;
  // it emits one stderr JSON line (type=temporal_path) for telemetry.
  // Ranking semantics remain identical when env is unset or =off.
  if (process.env.NOX_TEMPORAL_PATH && process.env.NOX_TEMPORAL_PATH !== "off") {
    try {
      const { report } = rerankByTemporalProximity(final as unknown as Parameters<typeof rerankByTemporalProximity>[0], query);
      if (report.isTemporal) {
        const queryHash = createHash("sha1").update(query).digest("hex").slice(0, 12);
        logTemporalProbe(report, queryHash);
      }
    } catch (e) {
      // observability must never break ranking
      process.stderr.write(JSON.stringify({ type: "temporal_path_error", err: String(e) }) + "\n");
    }
  }

  return final;
}

// ─── Format results ───────────────────────────────────────────────────────────

export function formatResults(results: SearchResult[]): string {
  if (results.length === 0) return "No results found.";
  return results
    .map((r, i) => {
      const preview = r.chunk_text.substring(0, 200).replace(/\n/g, " ");
      const tag = r.match_type ? ` [${r.match_type}]` : "";
      return `#${i + 1} [${r.score}${tag}] ${r.source_file}\n   "${preview}..."`;
    })
    .join("\n\n");
}

/**
 * Formatter for agents (MCP). `formatResults` shows 200 characters per hit, which is a preview
 * for a person at a terminal who can open the file. An agent usually cannot open it (the files
 * live on the memory host, or its permissions forbid it), so it saw the opening of the right
 * chunk and never the fact further down: measured 2026-11-06, 10 of 36 tasks answered when the
 * agent was told to search, and 25 of 40 runs tried to read the file the preview came from.
 *
 * Each hit carries its chunk id and its whole text (chunks are capped at MAX_CHUNK_CHARS at
 * ingest). A total budget keeps a 20-hit search bounded: a hit past the budget keeps at least
 * MIN_PER_HIT characters and says how to get the rest (`nox_mem_get`), so a cut is never silent.
 */
export const AGENT_OUTPUT_BUDGET_CHARS = 24_000;
const MIN_PER_HIT = 400;

export function formatResultsForAgent(results: SearchResult[], budget: number = AGENT_OUTPUT_BUDGET_CHARS): string {
  if (results.length === 0) return "No results found.";
  let used = 0;
  return results
    .map((r, i) => {
      const tag = r.match_type ? ` [${r.match_type}]` : "";
      const idPart = r.id != null ? ` · chunk ${r.id}` : "";
      const datePart = r.source_date ? ` · ${r.source_date}` : "";
      const head = `#${i + 1} [${r.score}${tag}] ${r.source_file}${idPart}${datePart}`;
      const room = Math.max(MIN_PER_HIT, budget - used);
      let body = r.chunk_text;
      if (body.length > room) {
        const how = r.id != null ? `nox_mem_get with id ${r.id}` : "open the source file";
        body = `${body.slice(0, room)}\n[cut at ${room} of ${r.chunk_text.length} characters: ${how} returns the rest]`;
      }
      used += body.length;
      return `${head}\n${body}`;
    })
    .join("\n\n---\n\n");
}

// ─── Test-only exports (named with _ prefix to signal "do not use externally") ─

export const _internals = {
  recordAccess,
  finalAccessIds,
  SOURCE_TYPE_BOOST,
  SECTION_BOOST,
  BOOST_TYPES,
  TYPE_BOOST_DELTA_FTS,
  TYPE_BOOST_DELTA_SEMANTIC,
  RECENCY_BOOST_DELTA_FTS,
  RECENCY_BOOST_DELTA_SEMANTIC,
  DISABLE_MUTEX_SECTION_SOURCE_TYPE,
  // G10d conditional mutex
  MUTEX_QUERY_ENTITY_THRESHOLD,
  DISABLE_CONDITIONAL_MUTEX,
  tierDelta,
  sourceTypeDelta,
  sectionDelta,
  salienceDelta,
};
