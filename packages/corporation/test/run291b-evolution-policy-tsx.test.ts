import { describe, expect, it } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("classifyAffectedPaths policy extensions", () => {
  it("classifies policy modules in any script extension as AgePolicy", () => {
    for (const p of ["packages/core/src/policy.ts", "packages/core/src/policy.tsx", "packages/core/src/policy.mts", "policy.jsx"]) {
      const res = classifyAffectedPaths([p]);
      expect(res.pathClass).toBe("AgePolicy");
      expect(res.protectedPaths).toContain(p);
    }
    expect(classifyAffectedPaths(["packages/core/src/policies.tsx"]).pathClass).not.toBe("AgePolicy");
  });
});
