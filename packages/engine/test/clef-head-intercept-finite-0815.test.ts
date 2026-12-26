import { describe, expect, test } from "vitest";
import { DEFAULT_CLEF_WEIGHTS, validateClefWeights, type ClefWeights } from "../src/packs/love/clefWeights.ts";

const mutated = (change: (w: ClefWeights) => void): ClefWeights => {
  const w = structuredClone(DEFAULT_CLEF_WEIGHTS);
  change(w);
  return w;
};

describe("validateClefWeights head intercept", () => {
  test("a NaN or infinite intercept is refused like a non-finite weight", () => {
    expect(() => validateClefWeights(mutated((w) => { w.heads.face.b = Number.NaN; }))).toThrow(/bad head face/);
    expect(() => validateClefWeights(mutated((w) => { w.heads.overall.b = Number.POSITIVE_INFINITY; }))).toThrow(/bad head overall/);
  });

  test("the shipped weights still validate", () => {
    expect(validateClefWeights(structuredClone(DEFAULT_CLEF_WEIGHTS)).version).toBe("placeholder-0");
  });
});
