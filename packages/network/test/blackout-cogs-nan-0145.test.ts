import { describe, expect, test } from "vitest";
import { estimateBlooioBlackoutCogsDeltaPerMau } from "../src/transport/router.ts";

describe("estimateBlooioBlackoutCogsDeltaPerMau", () => {
  test("non-finite inputs fall back to the defaults instead of NaN dollars", () => {
    const out = estimateBlooioBlackoutCogsDeltaPerMau({
      baseTechCogsPerMauUsd: Number.NaN,
      monthlyMessagesPerMau: Number.POSITIVE_INFINITY,
      blooioUnitUsd: Number.NaN,
      smsRcsBlendUnitUsd: Number.NaN,
      mcpWebOffloadShare: Number.NaN,
    });
    expect(out).toEqual(estimateBlooioBlackoutCogsDeltaPerMau());
    for (const value of [out.baselineTechCogsPerMauUsd, out.blackoutDeltaPerMauUsd, out.totalBlackoutTechCogsPerMauUsd]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  test("ordinary inputs are unchanged", () => {
    const out = estimateBlooioBlackoutCogsDeltaPerMau({ monthlyMessagesPerMau: 0 });
    expect(out.blackoutDeltaPerMauUsd).toBe(0);
    expect(out.totalBlackoutTechCogsPerMauUsd).toBe(0.92);
    expect(out.withinTargetBudget).toBe(true);
  });
});
