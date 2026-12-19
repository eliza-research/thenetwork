import { describe, expect, it } from "vitest";
import { classifyAffectedPaths, normalizeRepoPath } from "./ci-tier-guard.ts";

describe("ci tier guard trailing dot and space segments", () => {
  it("classifies a protected file spelled with a trailing dot or space as protected", () => {
    for (const path of ["packages/core/src/policy.ts.", "packages/core/src/policy.ts ", "packages/core/src/guard.ts.."]) {
      expect(classifyAffectedPaths([path]), path).toMatchObject({ tier: "Tier2Protected" });
    }
    expect(normalizeRepoPath("packages/core/src/policy.ts.")).toEqual({
      normalized: "packages/core/src/policy.ts",
      traversalEscape: false,
    });
    expect(classifyAffectedPaths(["packages/core/src/ics.ts"])).toMatchObject({ tier: "Tier1Routine" });
  });
});
