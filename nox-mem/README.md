# nox-mem

Pain-weighted hybrid memory engine for AI agents. Self-hosted, zero vendor lock-in.

**Stack:** TypeScript · Node 20+ · SQLite (FTS5 + sqlite-vec) · Gemini embeddings (default) · OpenAI-compat optional

## Quick start

```bash
npm i -g nox-mem
export GEMINI_API_KEY=AIza...   # https://aistudio.google.com/apikey
nox-mem stats                   # first run creates ~/.nox-mem/nox.db
nox-mem ingest notes/*.md       # one or many files
nox-mem search "what did we decide"
```

The database defaults to `~/.nox-mem/nox.db`; set `NOX_DB_PATH` to put it elsewhere (its folder is created if missing).

---

## Prerequisites

### System packages (Linux)

```bash
apt-get update
apt-get install -y build-essential python3
```

`build-essential` and `python3` matter only when `better-sqlite3` cannot download a prebuilt binary for your platform and has to compile its native addon (`node-gyp` uses `python3`). `inotify-tools` is not needed to install or to run `nox-mem watch`; only the optional systemd script `nox-mem-watch.sh` uses `inotifywait`.

### Node.js 20+

```bash
# Via NodeSource (Ubuntu/Debian); 22 is the current LTS, 20 is the minimum
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node --version  # expect v20.x or higher
```

---

## Install

### From npm (recommended)

```bash
npm i -g nox-mem
nox-mem stats
```

### Build from source

```bash
git clone https://github.com/totobusnello/nox-mem.git
cd nox-mem/nox-mem
npm ci
npm run build
npm install -g .
```

After either method, the `nox-mem` command is available globally.

---

## Environment variables

Put your settings in a `.env` and source it before running (the template is [`.env.example`](https://github.com/totobusnello/nox-mem/blob/main/nox-mem/.env.example) in the GitHub repo; it is **not** shipped in the npm package):

```bash
set -a; source ~/.nox-mem/.env; set +a
nox-mem stats
```

### Required

| Var | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | — | Google AI Studio key (default LLM + embedding provider). Without it search still works as keyword search; `vectorize`, `answer` and `kg-build` need it. |

### Common (all optional)

| Var | Default | Purpose |
|---|---|---|
| `NOX_DB_PATH` | `~/.nox-mem/nox.db` | SQLite database path. A missing parent directory is created (mode 0700). Its directory is auto-added to the op-audit allowlist. |
| `NOX_MEM_DIR` | — | **Not** the notes folder: nothing ingests or watches it. It only sets where pre-op snapshots go (`$NOX_MEM_DIR/.nox-snapshots`) and widens the op-audit allowlist. |
| `NOX_MEM_SCOPE` | unset | One sentence naming what the memory covers; the MCP server puts it in its `instructions` so the agent knows when a search can help. Without it the server sends no `instructions` (3.9.1+). Recommended, see [Key commands](#key-commands). Collapsed to one line, capped at 800 characters. |
| `NOX_MEM_INSTRUCTIONS` | unset | `off` sends no `instructions` even with a scope; `unscoped` sends the generic text when `NOX_MEM_SCOPE` is unset (it searches on unrelated changes too). Unset: instructions only when `NOX_MEM_SCOPE` is set. |
| `NOX_ALLOW_PROD_INGEST` | — | `1` skips the large-database ingest guard (same as `--allow-prod`). See [Large databases](#large-databases-the-ingest-guard). |

### API server

| Var | Default | Purpose |
|---|---|---|
| `NOX_API_PORT` | `18802` | HTTP API port. |
| `NOX_API_HOST` | `127.0.0.1` | HTTP API bind host. |
| `NOX_API_TOKEN` | — | If set, requires `Authorization: Bearer <token>` on the API. |

### Multi-provider (optional — default is Gemini / AI Studio)

| Var | Default | Purpose |
|---|---|---|
| `NOX_LLM_PROVIDER` | `gemini` | `gemini` (default) or `openai` (any OpenAI-compatible endpoint). `anthropic` is interface-ready but not yet implemented. |
| `NOX_LLM_MODEL` | `gemini-2.5-flash-lite` | LLM model id (e.g. `gpt-4o-mini`, `claude-3-5-haiku-20241022`). |
| `NOX_LLM_BASE_URL` | provider default | OpenAI-compat base URL — DeepSeek/OpenRouter/Together/Ollama/vLLM. Ignored for `anthropic`. |
| `NOX_LLM_API_KEY` | falls back to `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | LLM key. |
| `NOX_LLM_FALLBACK` | — | Fallback chain, e.g. `openai:gpt-4o-mini`. |
| `NOX_EMBEDDING_PROVIDER` | `gemini` | `gemini` (default) or `openai` (any OpenAI-compat endpoint). `voyage` is interface-ready but not yet implemented. Alias: `NOX_EMBED_PROVIDER`. |
| `NOX_EMBEDDING_MODEL` | `gemini-embedding-001` | Embedding model id (e.g. `text-embedding-3-large`, `voyage-3`). Alias: `NOX_EMBED_MODEL`. |
| `NOX_EMBEDDING_BASE_URL` | provider default | Embedding base URL for OpenAI-compat providers. Alias: `NOX_EMBED_BASE_URL`. |
| `NOX_EMBEDDING_API_KEY` | falls back to provider key | Embedding key. Alias: `NOX_EMBED_API_KEY`. |
| `NOX_EMBEDDING_DIM` | `3072` | Vector dimension. **MUST equal the vec0 table dim** — changing it requires re-embedding the whole corpus. Alias: `NOX_EMBED_DIM`. |

> ⚠️ **Dimension lock:** the sqlite-vec table is created with a fixed dimension. Switching embedding provider or model requires re-embedding the **entire corpus** with a single model at a single dimension, and that dimension must match the `vec0` table. `text-embedding-3-large` supports `dimensions=3072` (matches the default Gemini table); `text-embedding-3-small` is 1536 — only usable with a fresh/empty database. Set `NOX_EMBEDDING_MODEL` + `NOX_EMBEDDING_DIM` deliberately. Vectors from different models are not comparable — mixing silently corrupts semantic search.

### Advanced (safe to leave unset — defaults are standalone-neutral)

| Var | Default | Purpose |
|---|---|---|
| `OPENCLAW_WORKSPACE` | unset | Origin platform workspace root (origin/legacy only). ⚠️ Leave it unset on a standalone install: without `NOX_DB_PATH` it moves the database to `$OPENCLAW_WORKSPACE/tools/nox-mem/nox-mem.db`, a different and empty one. See [the workspace root](#where-files-are-keyed-from). |
| `NOX_OP_AUDIT_ALLOWED_PREFIXES` | derived from `NOX_DB_PATH`/`NOX_MEM_DIR` + origin defaults | Comma-sep path prefixes the DB/snapshots may live under. |
| `NOX_PRE_OP_SNAPSHOT_DIR` | `<NOX_MEM_DIR or the DB's folder>/.nox-snapshots` (standalone) | Pre-op snapshot directory. |
| `NOX_PROTECTED_NAMES` | empty | Comma-sep names never auto-merged in the KG. |
| `NOX_NAME_ALIASES` | empty | `from:To` name-normalization pairs for the KG. |
| `NOX_ENTITY_PATTERNS` / `NOX_PROJECT_PATTERNS` | empty | Terms for the legacy regex entity extractor. |
| `NOX_KNOWN_PROJECTS` | empty | Project slugs for `project-context-gen`. |
| `NOX_AGENT_NAME` | unset | Who is searching, written to `search_telemetry.requesting_agent` as `<surface>:<agent>` (`mcp:atlas`, `cli:unknown`; searches with `track=false` become `probe:<agent>`). Over HTTP the `X-Agent-Name` header wins. Only `[a-z0-9_.-]{1,40}` is kept; anything else is recorded as `invalid`. |
| `NOX_AGENTS` / `NOX_AGENTS_DIR` | empty / — | Multi-agent cross-search layout (no-op standalone). |
| `NOX_DISTILL_OUTCOMES_PATH` | unset | File where `session-distill` appends one JSON line of counts per real run (sessions pending/processed, memories extracted/deduped/ingested, blocks per outcome: `ok`, `empty`, `no_key`, `http_error`, `network_error`, `no_text`, `bad_json`). Unset, it writes nothing; the same counts go to stdout. Set it when a scheduler keeps no stdout. The directory must exist. |
| `NOX_WATCH_DIRS` | `<workspace>/memory`, `/shared` (+ OpenClaw agent folders) | Comma-sep **absolute** dirs for `nox-mem watch`. Unset on a standalone install it watches `~/.nox-mem/memory` (and `~/.nox-mem/shared` if present). Other folders: `NOX_WATCH_DIRS="$HOME/notes" nox-mem watch`. |
| `NOX_SPEAKER_FILTER` | empty | One-time V7 migration speaker classification. |
| `NOX_NOTION_TOKEN_PATH` | `/root/.config/notion/api_key` | Path of an optional Notion token file (only `doctor` looks at it). |

### Research switches (3.11.5, 3.11.6; defaults unchanged)

For research harnesses (leg ablations, sensitivity runs), not for tuning production. Each is read at call time; **with none set, rankings are exactly those of 3.11.4** (checked against a frozen 3.11.4 output in `src/__tests__/research-switches-parity.test.ts`).

| Var | Default | Purpose |
|---|---|---|
| `NOX_FTS_CANDIDATES` | `20` | Positive integer: the `LIMIT` of the FTS query in `search()`. Anything else falls back to 20. |
| `NOX_DEDUP_SKIP` | empty | Comma list of `L1,L2,L3,L4`: `dedupe()` layers to skip (L1 max 3 per file, L2 Jaccard ≥ 0.85, L3 type saturation with refill, L4 final per-file cap). An unknown token throws at call time. |
| `NOX_RRF_K` | `60` | RRF constant `k` in `1/(k+rank+1)`. |
| `NOX_RRF_W_FTS` / `NOX_RRF_W_SEM` | `1` / `1` | Weight of each FTS list (original query and expansion variants) / of the semantic list in the fusion. |
| `NOX_FUSION_KEY` | `prefix` | (3.11.6) How the RRF fusion keys a candidate: `prefix` = `source_file` + first 50 characters of the text (3.11.5 behaviour, byte-identical; two chunks of one file sharing a 50-char prefix merge into one key and add two RRF terms), `id` = the chunk id. Any other value throws at call time. The default stays `prefix`. |
| `NOX_SEARCH_TRACE` | unset | Path: appends one JSON line per `searchHybrid` call (query, `NOX_*` env without credentials, FTS SQL parameters and candidates with raw bm25, dense `k` and candidates with raw distance, leg states `ran`/`zero_matches`/`sql_error`/`fallback`/`off_by_design`, per-key RRF contributions and merged ids, pre-dedupe cut, input/output/dropped ids per dedupe layer, final ids). Tracing does not change the result. |

**3.11.6 fix: vec0 KNN `k` is clamped to 4,096.** sqlite-vec refuses a KNN `k` above 4,096, and `searchHybrid` asks the dense leg for `8 × limit`, so any search with `limit` > 512 threw inside the dense leg and silently fell back to FTS. Every KNN call now clamps `k` to 4,096 (`VEC0_MAX_K`), so the dense leg returns its top 4,096 instead of failing. Searches with `k` ≤ 4,096 are unchanged; when the clamp applies, the `NOX_SEARCH_TRACE` dense leg carries `kClamp: { requested, used }` and `k` is the value used.

In the trace, an FTS SQL error (which `search()` still turns into an empty list) shows as `sql_error`, and a dense leg that fell back to FTS (empty vector index, embedding failure) shows as `fallback` with the reason and the FTS list that stood in for it. `off_by_design` is reserved: no leg is switched off by design in 3.11.5.

---

## Multi-provider support

By default nox-mem uses **Gemini via Google AI Studio** for both LLM synthesis and embeddings (`GEMINI_API_KEY`, model `gemini-2.5-flash-lite`, embeddings `gemini-embedding-001` at 3072 dimensions).

`reflect` and embeddings are provider-pluggable at runtime — no rebuild required. `answer` calls Gemini (`GEMINI_API_KEY`). Note: some internal LLM operations (knowledge-graph extraction, consolidation, digest, session distill, query expansion) still call Gemini directly and require `GEMINI_API_KEY` even when another provider is set — full provider routing is on the roadmap.

### LLM synthesis (reflect)

Supported values for `NOX_LLM_PROVIDER`: `gemini` (default) · `openai` (any OpenAI-compatible endpoint). `anthropic` is interface-ready but not yet implemented.

**Example — DeepSeek via direct API (OpenAI-compat):**
```bash
NOX_LLM_PROVIDER=openai
NOX_LLM_BASE_URL=https://api.deepseek.com/v1
NOX_LLM_MODEL=deepseek-chat
NOX_LLM_API_KEY=sk-...
```

> `anthropic` (LLM) and `voyage` (embeddings) are interface-ready stubs — not implemented yet. Use `gemini` or any OpenAI-compatible endpoint today.

**Example — local Ollama:**
```bash
NOX_LLM_PROVIDER=openai
NOX_LLM_BASE_URL=http://127.0.0.1:11434/v1
NOX_LLM_MODEL=llama3.2
NOX_LLM_API_KEY=ollama
```

**Fallback chain:** `NOX_LLM_FALLBACK=openai:gpt-4o-mini` — tried if the primary LLM call fails.

### Embedding provider

Supported values for `NOX_EMBEDDING_PROVIDER` (alias `NOX_EMBED_PROVIDER`): `gemini` (default) · `openai` (any OpenAI-compat endpoint, including local Ollama/vLLM). `voyage` is a stub that cannot embed yet. Any other name (for example `openai-compat`) is rejected.

**Example — OpenAI native (3072-dim parity with default Gemini table):**
```bash
NOX_EMBEDDING_PROVIDER=openai
NOX_EMBEDDING_BASE_URL=https://api.openai.com/v1
NOX_EMBEDDING_MODEL=text-embedding-3-large
NOX_EMBEDDING_DIM=3072
NOX_EMBEDDING_API_KEY=sk-...
```

**Example — local Ollama embedding:**
```bash
NOX_EMBEDDING_PROVIDER=openai
NOX_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1
NOX_EMBEDDING_MODEL=nomic-embed-text
NOX_EMBEDDING_DIM=768          # must match the model's output dim
NOX_EMBEDDING_API_KEY=ollama
```

> ⚠️ **Dimension lock:** the sqlite-vec table is created once with a fixed dimension. Switching embedding provider or model requires re-embedding the **entire corpus** with a single model at a single dimension, and that dimension must match the `vec0` table. `text-embedding-3-large` supports `dimensions=3072` (matches the default Gemini table). `text-embedding-3-small` outputs 1536 — only usable with a fresh/empty database. Set `NOX_EMBEDDING_MODEL` + `NOX_EMBEDDING_DIM` deliberately and do not mix vectors from different models.

---

## Operation audit snapshots

All destructive operations (reindex, consolidate, compact, crystallize, kg-prune) create an atomic SQLite snapshot before mutating data. On a standalone install snapshots land in `<NOX_MEM_DIR or the database's folder>/.nox-snapshots` (for example `~/.nox-mem/.nox-snapshots/`); `NOX_PRE_OP_SNAPSHOT_DIR` overrides it. Retention: 7 days.

There is no restore command in the CLI. To restore, stop `nox-mem-api`, the watcher and anything else using the database, copy the snapshot over the database file, and only then delete the `-wal` and `-shm` files next to it (copying without removing a stale WAL corrupts the database):

```bash
cp ~/.nox-mem/.nox-snapshots/<snapshot>.db ~/.nox-mem/nox.db
rm -f ~/.nox-mem/nox.db-wal ~/.nox-mem/nox.db-shm
```

### Large databases: the ingest guard

Once the database holds more than 10,000 chunks, `ingest`, `ingest-entity` and `watch` refuse to write until you confirm it is the database you mean. The check stops a test or eval script from writing into your real database by accident. Confirm with either:

```bash
nox-mem ingest --allow-prod notes/*.md        # also: ingest-entity, watch
NOX_ALLOW_PROD_INGEST=1 nox-mem ingest notes/*.md
```

If the database is not the one you meant, point `NOX_DB_PATH` at another file instead.

---

## Sanity check

After install, verify the engine is healthy:

```bash
nox-mem doctor          # Core must be ✅/⚠️; ⚪ under "Optional integrations" is fine
nox-mem doctor --quiet  # scripts: prints only core problems, exits 1 if one failed

# Start the API server (default port 18802; NOX_API_PORT overrides)
nox-mem-api &

# Vector coverage: embedded / total (should be close to 1.0)
curl -s "http://127.0.0.1:${NOX_API_PORT:-18802}/api/health" | jq '.vectorCoverage | .embedded/.total'
```

`vectorCoverage` is an object (`embedded`, `total`, `orphans`, `indexOnly`), not a single number. If `embedded/total` is below 0.99 some chunks are not yet embedded — run `nox-mem vectorize` to catch up.

---

## Key commands

```
nox-mem search "query"     — hybrid search (FTS5 + semantic + RRF)
nox-mem search "q" --as-of 2026-05-01        — time-travel: chunks that existed then
nox-mem search "q" --changed-since 7d        — recency window (15m, 2h, 7d, 1w or ISO)
NOX_FTS_OR_FALLBACK=auto|on|off — FTS5 OR retry (stopwords dropped) when the AND query finds nothing; auto (default) = only when the key of the resolved embedding provider (NOX_EMBEDDING_PROVIDER, default gemini) is missing, so natural-language questions work on keyless installs and keyed setups are unchanged. An unrelated key such as OPENAI_API_KEY under the default gemini provider does not turn it off
NOX_HYBRID_FTS_QUERY=or|and — how the hybrid search (with embeddings) queries its FTS5 leg. or (default since 3.11.3) = the content words joined by OR; and = the whole question, which FTS5 ANDs (3.11.2 behaviour). With and, a natural-language question only matched chunks that contain every word, fillers included, so the two legs almost never agreed and hybrid search was in effect semantic-only
NOX_QUERY_EXPANSION=off|on — LLM query rewrites (gemini-2.5-flash-lite) fused as extra FTS lists. off by default since 3.11.3: each rewrite weighs as much as the whole semantic list, so the lexical side outweighed the semantic one. The meta row expansion_enabled='false' still switches it off when on
NOX_QUERY_EMBED_TIMEOUT_MS=5000 — time budget for embedding a search/reflect query (retries included). When the provider is slower than this, search falls back to FTS5 instead of waiting. 0 disables the budget. Ingest and vectorize are not affected
nox-mem answer "question"  — grounded answer with citations (needs GEMINI_API_KEY); --as-of / --changed-since filter the evidence
nox-mem ingest <files...>  — ingest one or more markdown/json files; a directory is an error naming it, the other files still run, exit 1 if any failed
nox-mem watch              — auto-ingest changes; set NOX_WATCH_DIRS=/abs/dir[,/abs/dir2] (see Environment variables)
nox-mem reindex            — rebuild the index from <workspace>/memory and /shared (see warning below)
nox-mem tombstones         — files gone from disk whose chunks are still stored (review queue); --all, --json
nox-mem tombstone-keep <f> — review outcome: keep that content on purpose
nox-mem tombstone-purge <f> — delete a tombstoned file's chunks (snapshot first; --dry-run)
nox-mem vectorize          — embed any unembedded chunks
nox-mem stats              — chunk/entity/vector counts
nox-mem kg-build           — extract knowledge graph entities
nox-mem reflect "question" — synthesis over memory + KG, with cited sources
nox-mem session-distill    — distill memories from agent session JSONL files (Gemini; oldest first; --dry-run,
                             --agents, --lookback-days, --max-sessions); stored as `distilled`, which never decays.
                             Multi-agent layouts only (NOX_AGENTS_DIR); on a standalone install there is nothing to read
nox-mem-api                — start HTTP API on $NOX_API_PORT (default 18802)
nox-mem-mcp                — start MCP server over stdio (22 tools, incl. nox_mem_answer and nox_mem_get, for agents)
nox-mem doctor             — health check (core + optional integrations)
nox-mem --help             — full command reference
```

Wire the MCP server into Claude Code:

```bash
claude mcp add nox-mem -e NOX_DB_PATH="$HOME/.nox-mem/nox.db" -e GEMINI_API_KEY="$GEMINI_API_KEY" \
  -e NOX_MEM_SCOPE="the billing API and its deploy pipeline, and the data warehouse" -- nox-mem-mcp
```

**Say what the memory covers (`NOX_MEM_SCOPE`).** An agent that is never told the memory holds
something relevant does not search it: in our evaluation (Claude Code, Sonnet 5.5) an agent with
the MCP server connected and no other guidance searched in 5% of tasks that needed the memory and
answered 7% of them right. The server now sends MCP `instructions` (the one server-side text that
clients keep in context before the agent picks a tool) saying when to search. With a one-sentence
scope in `NOX_MEM_SCOPE`, the same tasks were answered right 53% of the time, and the agent
searched on 2% of control tasks that the memory could not help with. Without a scope the server
sends no instructions (since 3.9.1): a generic version was about as accurate (56%), but it also
searched on a third of unrelated configuration changes, so it is only sent if you ask for it with
`NOX_MEM_INSTRUCTIONS=unscoped`. So set the scope: name the projects or systems your memory holds,
in one sentence, as you would to a new colleague. `NOX_MEM_INSTRUCTIONS=off` sends no instructions
even with a scope.
These numbers are from one model, one client and one corpus; the instructions did not make the
agent record decisions (`nox_mem_decision_set`) any more often.

HTTP endpoints worth knowing: `GET /api/health`, `GET /api/search?q=`, `GET /api/brief`, `POST /api/answer`, `GET /api/kg`, and `GET /api/reflect?q=…` (synthesis over memory + KG; `q` is required, a request without it is a 400).

The temporal filter is also on HTTP (`?as_of=` / `?changed_since=` on `/api/search`, or the same keys in a POST body) and MCP (`as_of` / `changed_since` on `nox_mem_search`). `answer` takes it too: `--as-of` / `--changed-since` on the CLI, and `as_of` / `changed_since` on `POST /api/answer` and on the `nox_mem_answer` MCP tool. A bad or blank date gives exit 2 / HTTP 400 / MCP `isError`. It is a hard SQL pre-filter on `created_at` / `updated_at` (ingestion time), not a ranking boost. `as_of` answers *which chunks existed then*, not *what they said then*: there is no version history, so a chunk edited after the date comes back with its current text. A bare date means the whole day in UTC (`--as-of 2026-05-01` includes 23:59 that day; `--changed-since 2026-05-01` starts at 00:00); a time without an offset is read as UTC. An unparseable date is an error on every surface (exit 2 / HTTP 400 / MCP `isError`), never a silently unfiltered search.

> ⚠️ **`reindex` rebuilds only from `<workspace>/memory` and `/shared`** (`~/.nox-mem` on a standalone install; see below). If that source is missing or empty while the DB holds chunks, it **refuses before touching the DB**. It runs in one transaction: if the rebuild would drop more than 10% of the distinct content, it rolls back before commit (`NOX_REINDEX_MIN_RETENTION_RATIO`, override `NOX_REINDEX_ALLOW_WIPE=1`). Files under those two folders that left the disk are tombstoned, not deleted, and chunks ingested from anywhere else are left alone. Preview with `nox-mem reindex --dry-run`. On a standalone install that adds notes with `nox-mem ingest <file>` you normally do not need `reindex`.

> **Re-ingesting and deleting files.** Ingest compares a file's chunks with what is stored: unchanged chunks keep their id, embedding and access history, so re-saving a file costs nothing and references to its chunks (briefs, telemetry, knowledge-graph evidence) stay valid. Only new or edited text is written and embedded. When a file is deleted or moved away, its chunks are **not** removed: the watcher (or the next `reindex`) records a tombstone, the chunks stay searchable, and `nox-mem tombstones` lists them for review. If the same text shows up under a new path, the new file takes over the existing rows (a rename keeps ids). Chunks are only deleted by `nox-mem tombstone-purge <file>`, which takes a snapshot first.

> <a id="where-files-are-keyed-from"></a>**Where files are keyed from.** Every stored chunk records its file relative to a workspace root, and the layout under it means something: `memory/entities/<type>/` files get the entity format, `memory/` and `shared/` are what `reindex` and `watch` cover. The root is `$OPENCLAW_WORKSPACE` if set; else `/root/.openclaw/workspace` if that directory exists; else **`~/.nox-mem`**, so on a standalone install notes in `~/.nox-mem/memory` are keyed `memory/…` and files elsewhere `../…`. Up to 3.5.x a standalone install keyed everything relative to `/root/.openclaw/workspace` (`../../../home/you/…`), so entity files were ingested as plain notes; the first open under 3.6.0 (schema 20) rewrites those keys once and leaves a copy of the database at `<db>.pre-v20-keys.bak`. Re-ingest your `memory/entities/` files afterwards to get the entity format.

> **Where the database lives.** `NOX_DB_PATH` if set; else `$OPENCLAW_WORKSPACE/tools/nox-mem/nox-mem.db`; else an existing `<package>/nox-mem.db` (installs from ≤3.4 keep working — with a warning if it sits inside `node_modules`, which `npm update -g` replaces); else `~/.nox-mem/nox.db`. `nox-mem doctor` prints the resolved path.

> Without embeddings, search is FTS5 keyword search. When every term must match and nothing does, the OR fallback (see `NOX_FTS_OR_FALLBACK` above) retries with the content words, so a full question (`"when was the zebra migration?"`) still finds `zebra migration`. Run `vectorize` for semantic search.

---

## sqlite-vec and platform binaries

`sqlite-vec` ships native `.so`/`.dylib`/`.dll` files as platform-specific optional npm packages (`sqlite-vec-linux-x64`, `sqlite-vec-darwin-arm64`, etc.). A plain `npm install` on a supported platform automatically resolves and downloads the correct binary — no `postinstall` script required. The nox-mem `package.json` explicitly lists all platform variants under `optionalDependencies` so package managers that strip optional deps by default still see them declared.

---

*MIT License — Copyright (c) 2026 Luiz Antonio Busnello (Toto)*
