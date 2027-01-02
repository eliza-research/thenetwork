import { describe, expect, test } from "vitest";
import { DEFAULT_RELAY_CLEF_WEIGHTS, directRelayClefWeights, validateRelayClefWeights, type RelayClefWeights } from "../src/relayClef.ts";

const clone = (): RelayClefWeights => structuredClone(DEFAULT_RELAY_CLEF_WEIGHTS);

describe("validateRelayClefWeights severe and uncertain rules", () => {
  test("accepts the shipped weight sets", () => {
    expect(validateRelayClefWeights(clone()).version).toBe(DEFAULT_RELAY_CLEF_WEIGHTS.version);
    expect(validateRelayClefWeights(directRelayClefWeights()).mode).toBe("direct");
  });

  test("refuses a severe rule that can never block", () => {
    const nanMin = clone();
    nanMin.heads.harassment.severe = { features: ["threat", "slur"], min: Number.NaN };
    expect(() => validateRelayClefWeights(nanMin)).toThrow();

    const highMin = clone();
    highMin.heads.harassment.severe = { features: ["threat"], min: 1.5 };
    expect(() => validateRelayClefWeights(highMin)).toThrow();

    const unknownFeature = clone();
    unknownFeature.heads.harassment.severe = { features: ["threats"], min: 0.85 };
    expect(() => validateRelayClefWeights(unknownFeature)).toThrow();

    const noFeatures = clone();
    noFeatures.heads.harassment.severe = { features: [], min: 0.85 };
    expect(() => validateRelayClefWeights(noFeatures)).toThrow();
  });

  test("refuses an uncertain rule with a non-finite or out-of-range threshold", () => {
    const nanFloor = clone();
    nanFloor.uncertain = { minConfidence: 0.6, floor: Number.NaN };
    expect(() => validateRelayClefWeights(nanFloor)).toThrow();

    const highConfidence = clone();
    highConfidence.uncertain = { minConfidence: 2, floor: 0.3 };
    expect(() => validateRelayClefWeights(highConfidence)).toThrow();
  });
});
