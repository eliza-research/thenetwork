import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-visiblecandidates-self", () => {
  test("sim-visiblecandidates-self", () => {
    { const source = readFileSync(new URL("../src/apps/slop/baselines.ts", import.meta.url), "utf8"); expect(source).toContain("if (b.id === a.id || ex.held.has(b.id) || ex.pairBlocked(a.id, b.id)) continue;"); }
    { expect(source).toContain("visibleCandidates"); }
  });
});
