# Changelog

Release notes up to 3.11.6 live in `README.md` and in the GitHub release of each tag. This file starts
with the changes that are not released yet.

## Unreleased

### Changed (scoring)

- **`access_count` counts only what `searchHybrid` returns, once per search.** Each leg used to
  bump every one of its own candidates before fusion (FTS `limit × 2`, dense `limit × 4`, plus one
  FTS batch per expansion variant). A chunk found by both legs got +2, a candidate the fusion
  dropped got +1, and `last_accessed_at` moved with them. The FTS bump also landed before the dense
  leg read the counters, inside the same search. The legs now pass `trackAccess = false`, and
  `searchHybrid` records access once, after dedupe, on the ids it returns (each id once).
  `trackAccess = false` (health checks, canaries) still writes nothing.
- The duplicate lookups at ingest (`dedup.ts`, 2 calls) and in `consolidate` (1 call) no longer
  count access: they are not someone retrieving.
- **`answer` counts access only on the `topK` chunks it keeps.** Its retrieval asks `searchHybrid`
  for `topK × 2` to survive its own dedupe and keeps `topK`, so the cut half was counted without
  reaching the answer. It now searches with `deferAccess` (new optional field of `SearchCaller`:
  `searchHybrid` skips the access write but keeps the telemetry label, `answer:<agent>` and not
  `probe:`) and records one access on each kept chunk through `recordAccessForIds`.
- Unchanged: a direct `search()` call that returns its rows to a reader (CLI `--no-hybrid`,
  `reflect`'s FTS fallback) still counts what it returns.

This changes ranking when `NOX_SALIENCE_MODE=active`, because `access_count` and
`last_accessed_at` feed the salience score and the brief. Counters already accumulated in an
existing database are left as they are; this release does not reset them.
