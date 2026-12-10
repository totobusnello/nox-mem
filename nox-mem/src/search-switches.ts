/**
 * search-switches.ts — research switches for the search path (3.11.5).
 *
 * Every switch is read from the environment AT CALL TIME and defaults to the
 * behaviour of 3.11.4: with none of them set, rankings are unchanged. They exist
 * for research harnesses (leg-ablation study), not for production tuning.
 *
 *   NOX_FTS_CANDIDATES   positive int, default 20: the LIMIT of the FTS query in search()
 *   NOX_DEDUP_SKIP       comma list of L1,L2,L3,L4: dedupe() layers to skip; unknown token throws
 *   NOX_RRF_K            RRF constant, default 60
 *   NOX_RRF_W_FTS        weight of every FTS batch in the RRF fusion, default 1
 *   NOX_RRF_W_SEM        weight of the semantic batch in the RRF fusion, default 1
 *   NOX_SEARCH_TRACE     path: one JSON line appended per searchHybrid call
 *   NOX_FUSION_KEY       `prefix` (default) or `id`: how the RRF fusion keys a candidate (3.11.6); unknown value throws
 */

import { appendFileSync } from "fs";

export const DEFAULT_FTS_CANDIDATES = 20;
export const DEFAULT_RRF_K = 60;

/**
 * sqlite-vec refuses a KNN `k` above 4,096 ("k value in knn query too large,
 * provided N and the limit is 4096"). Every KNN call clamps to this (3.11.6);
 * before, any search with limit > 512 threw in the dense leg and fell back to FTS.
 */
export const VEC0_MAX_K = 4096;

/** k to hand to vec0: the requested k, clamped to VEC0_MAX_K. Unchanged for k <= 4,096. */
export function clampKnnK(k: number): number {
  return k > VEC0_MAX_K ? VEC0_MAX_K : k;
}

export type FusionKeyMode = "prefix" | "id";

/** NOX_FUSION_KEY: `prefix` (default, 3.11.5 behaviour) or `id`. Anything else throws. */
export function fusionKeyMode(env: NodeJS.ProcessEnv = process.env): FusionKeyMode {
  const raw = env.NOX_FUSION_KEY;
  if (raw === undefined || raw.trim() === "") return "prefix";
  const t = raw.trim().toLowerCase();
  if (t === "prefix" || t === "id") return t;
  throw new Error(`NOX_FUSION_KEY: unknown value "${raw.trim()}" (valid: prefix,id)`);
}

export type DedupLayer = "L1" | "L2" | "L3" | "L4";
const LAYERS: readonly DedupLayer[] = ["L1", "L2", "L3", "L4"];

/** Positive integer from NOX_FTS_CANDIDATES; anything else (unset, 0, negative, 1.5, "abc") → 20. */
export function ftsCandidates(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NOX_FTS_CANDIDATES;
  if (raw === undefined) return DEFAULT_FTS_CANDIDATES;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return DEFAULT_FTS_CANDIDATES;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_FTS_CANDIDATES;
}

/** Layers listed in NOX_DEDUP_SKIP. Empty/unset → none. An unknown token throws. */
export function dedupSkip(env: NodeJS.ProcessEnv = process.env): Set<DedupLayer> {
  const out = new Set<DedupLayer>();
  const raw = env.NOX_DEDUP_SKIP;
  if (raw === undefined || raw.trim() === "") return out;
  for (const part of raw.split(",")) {
    const tok = part.trim().toUpperCase();
    if (!tok) continue;
    if (!(LAYERS as readonly string[]).includes(tok)) {
      throw new Error(`NOX_DEDUP_SKIP: unknown layer "${part.trim()}" (valid: ${LAYERS.join(",")})`);
    }
    out.add(tok as DedupLayer);
  }
  return out;
}

function finiteNumber(raw: string | undefined, min: number, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export interface RrfParams { k: number; wFts: number; wSem: number }

/** K ≥ 0 (default 60); weights ≥ 0 (default 1). Invalid values fall back to the default. */
export function rrfParams(env: NodeJS.ProcessEnv = process.env): RrfParams {
  return {
    k: finiteNumber(env.NOX_RRF_K, 0, DEFAULT_RRF_K),
    wFts: finiteNumber(env.NOX_RRF_W_FTS, 0, 1),
    wSem: finiteNumber(env.NOX_RRF_W_SEM, 0, 1),
  };
}

export function searchTracePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const p = env.NOX_SEARCH_TRACE;
  return p && p.trim() !== "" ? p.trim() : null;
}

/** NOX_* variables as set, minus anything that looks like a credential. */
export function effectiveNoxEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(env).sort()) {
    if (!k.startsWith("NOX_") || /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k)) continue;
    out[k] = env[k] ?? "";
  }
  return out;
}

// ─── Trace shapes ─────────────────────────────────────────────────────────────

export type LegState = "ran" | "zero_matches" | "sql_error" | "fallback" | "off_by_design";

export interface FtsTraceRow { id: number; bm25: number; score: number }

/** One search() call (one FTS leg: the original query or one expansion variant, or a semantic fallback). */
export interface FtsLegTrace {
  query: string;
  states: LegState[];
  /** Why the leg is in each non-"ran" state. */
  notes: string[];
  attempts: Array<{ match: string; params: unknown[]; limit: number; rows: number; error?: string }>;
  /** Every row the SQL returned, ordered by score after boosts (the order search() sorts into). */
  candidates: FtsTraceRow[];
  /** ids that left search() toward the fusion (candidates sliced to the call's limit). */
  returned: number[];
}

export interface DenseTraceRow { id: number; distance: number; score: number }

export interface DenseLegTrace {
  query: string;
  states: LegState[];
  notes: string[];
  /** k handed to vec0 (after the 4,096 clamp). */
  k: number | null;
  /** Set only when the clamp applied: k asked for vs k used. */
  kClamp?: { requested: number; used: number };
  candidates: DenseTraceRow[];
  returned: number[];
  /** Set when states includes "fallback": the FTS leg that stood in for the dense leg. */
  fallbackFts?: FtsLegTrace;
}

export interface DedupLayerTrace {
  layer: DedupLayer;
  skipped: boolean;
  input: Array<number | undefined>;
  output: Array<number | undefined>;
  dropped: Array<{ id: number | undefined; reason: string }>;
}

export interface DedupTrace { layers: DedupLayerTrace[]; final: Array<number | undefined> }

export function appendTrace(path: string, record: unknown): void {
  try {
    appendFileSync(path, JSON.stringify(record) + "\n");
  } catch (e) {
    // tracing must never change or break a search
    process.stderr.write(`[WARN] NOX_SEARCH_TRACE write failed: ${(e as Error).message}\n`);
  }
}
