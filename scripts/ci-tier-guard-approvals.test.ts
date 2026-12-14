import { describe, expect, test } from "vitest";
import { evaluateCiTierGuard } from "./ci-tier-guard.ts";

const tier2 = (humanApprovals: number) => evaluateCiTierGuard({
  changedPaths: ["spec/memberAge.md"],
  isAutonomousPr: true,
  humanApprovals,
  tsOfficerApproved: true,
});

describe("evaluateCiTierGuard approval count", () => {
  test("a non-finite approval count does not satisfy sign-off", () => {
    expect(tier2(Number.NaN).ok).toBe(false);
    expect(tier2(Number.POSITIVE_INFINITY).ok).toBe(false);
  });

  test("real approval counts keep their reading", () => {
    expect(tier2(2).ok).toBe(true);
    expect(tier2(1).ok).toBe(false);
    expect(tier2(0).code).toBe("TIER2_DUAL_SIGNOFF_REQUIRED");
  });
});
