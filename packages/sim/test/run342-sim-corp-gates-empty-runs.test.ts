import { describe, expect, test } from "vitest";
import { corpSimGates } from "../src/apps/corp/gates.ts";

describe("sim-corp-gates-empty-runs", () => {
  test("sim-corp-gates-empty-runs", () => {
    { expect(corpSimGates([]).length).toBeGreaterThan(0); expect(corpSimGates([]).every((g) => !g.pass)).toBe(true); }
    { expect(corpSimGates([]).map((g) => g.id)).toContain("corp_all_invariants_hold"); }
  });
});
