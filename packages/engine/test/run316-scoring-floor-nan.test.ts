import { describe, expect, test } from "vitest";
import { floorViolation } from "../src/scoring.ts";

describe("scoring-floor-nan", () => {
  test("scoring-floor-nan", () => {
    const w = { cfg: { floors: { fit: Number.NaN, mutualBenefit: 0, confidence: 0, maxSocialRisk: 1, judgeDimension: 0 }, judge: { verdictGates: false } } } as never;
    const k = { fit: 0, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1 } as never;
    expect(floorViolation(w, k)).toBe("non_finite_floor");
  });
});
