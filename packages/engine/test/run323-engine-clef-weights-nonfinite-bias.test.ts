import { describe, expect, test } from "vitest";
import { DEFAULT_CLEF_WEIGHTS, validateClefWeights } from "../src/packs/dating/clefWeights.ts";

describe("engine-clef-weights-nonfinite-bias", () => {
  test("engine-clef-weights-nonfinite-bias", () => {
    expect(() => validateClefWeights({ ...DEFAULT_CLEF_WEIGHTS, heads: { ...DEFAULT_CLEF_WEIGHTS.heads, face: { w: {}, b: NaN } } })).toThrow();
    expect(() => validateClefWeights({ ...DEFAULT_CLEF_WEIGHTS, calibration: { ...DEFAULT_CLEF_WEIGHTS.calibration, face: { mean: 0.5, sd: Infinity } } })).toThrow();
    expect(validateClefWeights(DEFAULT_CLEF_WEIGHTS)).toBe(DEFAULT_CLEF_WEIGHTS);
  });
});
