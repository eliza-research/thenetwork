import { describe, expect, test } from "vitest";
import { floorViolation } from "../src/scoring.ts";

// The verdict blend itself needs a full World; this pins the gate the NaN used to bypass:
// a socialRisk component at the ceiling must trip the ceiling, not read as 0.
describe("social risk ceiling", () => {
  const w = { cfg: { floors: { fit: 0, mutualBenefit: 0, confidence: 0, maxSocialRisk: 0.5, judgeDimension: 0 }, judge: { verdictGates: false } } } as never;
  const k = { fit: 1, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 1, confidence: 1 };
  test("maximum social risk trips the ceiling", () => {
    expect(floorViolation(w, k)).toBe("social_risk_ceiling");
  });
});
