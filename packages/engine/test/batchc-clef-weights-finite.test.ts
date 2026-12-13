import { describe, expect, it } from "vitest";
import { DEFAULT_CLEF_WEIGHTS, validateClefWeights } from "../src/packs/dating/clefWeights.ts";

const clone = () => structuredClone(DEFAULT_CLEF_WEIGHTS);

describe("validateClefWeights non-finite and blank fields", () => {
  it("rejects a NaN or infinite head bias", () => {
    const a = clone(); a.heads.face.b = Number.NaN;
    expect(() => validateClefWeights(a)).toThrow();
    const b = clone(); b.heads.body.b = Number.POSITIVE_INFINITY;
    expect(() => validateClefWeights(b)).toThrow();
  });
  it("rejects an infinite calibration sd and a blank version", () => {
    const a = clone(); a.calibration.overall.sd = Number.POSITIVE_INFINITY;
    expect(() => validateClefWeights(a)).toThrow();
    const b = clone(); b.version = "   ";
    expect(() => validateClefWeights(b)).toThrow();
  });
  it("still accepts the shipped placeholder", () => {
    expect(validateClefWeights(clone()).version).toBe(DEFAULT_CLEF_WEIGHTS.version);
  });
});
