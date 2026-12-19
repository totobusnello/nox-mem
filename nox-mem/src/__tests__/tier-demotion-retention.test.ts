// evaluateTiers core → working gives back the retention that promotion cleared.
// Promotion to core sets retention_days NULL (never decays); before this fix demotion left it NULL,
// so a chunk promoted once never decayed again. Demotion now gives what ingestion gives: the
// `<!-- retention: ... -->` override in the source file, else the type table.
//
// Run: npx tsc && node --test dist/__tests__/tier-demotion-retention.test.js

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { evaluateTiers } from "../tier-manager.js";

const WS = mkdtempSync(join(tmpdir(), "nox-tier-demotion-"));
mkdirSync(join(WS, "memory"), { recursive: true });
writeFileSync(join(WS, "memory", "plain.md"), "# a note without override\n");
writeFileSync(join(WS, "memory", "override.md"), "<!-- retention: 365 -->\n# kept a year by its author\n");
writeFileSync(join(WS, "memory", "never.md"), "<!-- retention: never -->\n# never decays by its author\n");
after(() => rmSync(WS, { recursive: true, force: true }));

type Seed = [id: number, type: string, ret: number | null, src: string | null, access: number, last: string | null];
const OLD = "2026-01-01T00:00:00.000Z";
const SEED: Seed[] = [
  [1, "daily", null, "memory/plain.md", 0, null],      // → working, 90 (type table)
  [2, "other", null, "memory/override.md", 0, OLD],    // → working, 365 (override)
  [3, "distilled", null, null, 0, null],               // → working, NULL (never decays by type)
  [4, "team", 400, null, 0, null],                     // → working, keeps 400 (already decays)
  [5, "other", null, null, 7, OLD],                    // access >= 5 → stays core
  [6, "other", null, null, 1, "NOW"],                  // accessed now → stays core
  [7, "other", null, "memory/gone.md", 0, null],       // source gone → working, 90
  [8, "feedback", null, null, 0, null],                // → working, NULL
  [9, "other", null, "memory/never.md", 0, null],      // → working, NULL (override never)
];

function seed(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE chunks (id INTEGER PRIMARY KEY, chunk_type TEXT, tier TEXT, retention_days INTEGER,
             source_file TEXT, access_count INTEGER DEFAULT 0, last_accessed_at TEXT,
             created_at TEXT DEFAULT (datetime('now')), updated_at TEXT)`);
  const ins = db.prepare(`INSERT INTO chunks (id, chunk_type, tier, retention_days, source_file, access_count, last_accessed_at)
                          VALUES (?, ?, 'core', ?, ?, ?, ?)`);
  for (const [id, type, ret, src, access, last] of SEED) ins.run(id, type, ret, src, access, last === "NOW" ? new Date().toISOString() : last);
  return db;
}

test("core → working gives back the retention ingestion gives; a retention already set is kept", () => {
  const db = seed();
  const r = evaluateTiers(db, WS);
  assert.equal(r.demoted, 7);
  const got = Object.fromEntries((db.prepare("SELECT id, tier, retention_days FROM chunks ORDER BY id").all() as
    Array<{ id: number; tier: string; retention_days: number | null }>).map((x) => [x.id, [x.tier, x.retention_days]]));
  assert.deepEqual(got, {
    1: ["working", 90], 2: ["working", 365], 3: ["working", null], 4: ["working", 400], 5: ["core", null],
    6: ["core", null], 7: ["working", 90], 8: ["working", null], 9: ["working", null],
  });
  const touched = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE updated_at IS NOT NULL").get() as { n: number };
  assert.equal(touched.n, 7);
});

test("a second evaluation changes nothing more in the band", () => {
  const db = seed();
  evaluateTiers(db, WS);
  const before = JSON.stringify(db.prepare("SELECT id, tier, retention_days FROM chunks ORDER BY id").all());
  evaluateTiers(db, WS);
  assert.equal(JSON.stringify(db.prepare("SELECT id, tier, retention_days FROM chunks ORDER BY id").all()), before);
});
