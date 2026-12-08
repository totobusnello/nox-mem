// Writes (argv[2]) the ranked searchHybrid output of the research fixture as JSON.
// Usage: node dist/__tests__/parity-dump.js <out.json>
// Used ONCE, against a v3.11.4 checkout, to freeze fixtures/parity-3.11.4.json
// (see research-switches-parity.test.ts for the recipe). Not a test.
import { writeFileSync } from "node:fs";
import { setupEnv, buildFixture, project, PARITY_QUERIES, PARITY_LIMITS } from "./research-fixture.js";

setupEnv("nox-mem-parity-dump-");
await buildFixture();
const { searchHybrid } = await import("../search.js");
const out: Record<string, unknown> = {};
for (const q of PARITY_QUERIES) {
  for (const limit of PARITY_LIMITS) {
    out[`${q}|${limit}`] = project(await searchHybrid(q, limit, false));
  }
}
writeFileSync(process.argv[2]!, JSON.stringify(out, null, 1) + "\n");
process.exit(0);
