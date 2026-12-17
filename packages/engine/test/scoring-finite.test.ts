import { describe, expect, test } from "vitest";
import { floorViolation, netValue } from "../src/scoring.ts";

const components = (over: Record<string, number> = {}) => ({
  fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 0.5, timingFit: 0.5,
  activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0.1,
  confidence: 0.9, ...over,
});
const world = (weights: Record<string, number>) => ({
  cfg: {
    weights,
    floors: { fit: 0.2, mutualBenefit: 0.2, confidence: 0.2, maxSocialRisk: 0.8, judgeDimension: 0.2 },
  },
}) as never;
const weights = { fit: 1, mutualBenefit: 1, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0 };

describe("scoring finite guards", () => {
  test("a NaN component is a floor violation, not a pass", () => {
    expect(floorViolation(world(weights), components({ fit: Number.NaN }) as never)).toBe("non_finite_component");
    expect(floorViolation(world(weights), components() as never)).toBeUndefined();
  });
  test("netValue stays finite with zero or NaN weights", () => {
    expect(netValue(world({ ...weights, fit: 0, mutualBenefit: 0 }), components() as never)).toBe(0);
    expect(Number.isFinite(netValue(world({ ...weights, fit: Number.NaN }), components({ fit: Number.NaN }) as never))).toBe(true);
    expect(netValue(world(weights), components() as never)).toBeGreaterThan(0);
  });
});
