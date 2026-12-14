import { describe, expect, test } from "vitest";
import { estimateBlooioBlackoutCogsDeltaPerMau } from "../src/transport/router.ts";

describe("blackout-cogs-nonfinite-inputs", () => {
  test("blackout-cogs-nonfinite-inputs", () => {
    const est = estimateBlooioBlackoutCogsDeltaPerMau({ baseTechCogsPerMauUsd: Number.NaN, monthlyMessagesPerMau: Number.NaN });
    expect(Number.isFinite(est.totalBlackoutTechCogsPerMauUsd)).toBe(true);
    expect(est.baselineTechCogsPerMauUsd).toBe(0.92);
    expect(estimateBlooioBlackoutCogsDeltaPerMau().baselineTechCogsPerMauUsd).toBe(0.92);
  });
});
