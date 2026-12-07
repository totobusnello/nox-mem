// The salience recency half-life must come from the canonical retention table (retention.ts).
// Until 3.11.3 salience.ts kept its own copy without `distilled` and `digest`, so a distilled
// chunk (written with retention_days = NULL, never-decay by DECISIONS 2026-10-27 #3) decayed over
// the 90-day fallback inside salience while the rest of the package treated it as never-decaying.
//
// Run: npm test   (or: npx tsc && node --test dist/__tests__/salience-retention.test.js)

import { test } from "node:test";
import assert from "node:assert/strict";
import { RETENTION_BY_TYPE, DEFAULT_RETENTION_DAYS } from "../retention.js";
import { resolveRetentionDays, recencyComponent } from "../salience.js";

test("every type of the canonical table resolves the same in salience (null = never-decay = 0)", () => {
  for (const [type, days] of Object.entries(RETENTION_BY_TYPE)) {
    assert.equal(resolveRetentionDays(null, type), days === null ? 0 : days, `type ${type}`);
  }
});

test("a distilled chunk with NULL retention never decays in salience", () => {
  const days = resolveRetentionDays(null, "distilled");
  const now = Date.parse("2026-12-07T00:00:00Z");
  assert.equal(recencyComponent("2025-01-01T00:00:00Z", null, days, now), 1.0);
});

test("an explicit retention_days on the chunk still wins over the type default", () => {
  assert.equal(resolveRetentionDays(30, "distilled"), 30);
  assert.equal(resolveRetentionDays(0, "lesson"), 0);
});

test("unknown or missing type falls back to the canonical default", () => {
  assert.equal(resolveRetentionDays(null, "not-a-type"), DEFAULT_RETENTION_DAYS);
  assert.equal(resolveRetentionDays(null, null), DEFAULT_RETENTION_DAYS);
  assert.equal(resolveRetentionDays(undefined, undefined), DEFAULT_RETENTION_DAYS);
});
