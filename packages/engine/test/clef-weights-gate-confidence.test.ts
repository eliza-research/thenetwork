import { describe, expect, test } from "vitest";
import { DEFAULT_CLEF_WEIGHTS, validateClefWeights, type ClefWeights } from "../src/packs/dating/clefWeights.ts";

const mutated = (change: (w: ClefWeights) => void): ClefWeights => {
  const w = structuredClone(DEFAULT_CLEF_WEIGHTS);
  change(w);
  return w;
};

describe("validateClefWeights gate and confidence", () => {
  test("an impossible gate, body-type or confidence value is refused by name", () => {
    expect(() => validateClefWeights(mutated((w) => { w.gate.oneAdult = 1.5; }))).toThrow(/gate/);
    expect(() => validateClefWeights(mutated((w) => { w.gate.oneAdult = Number.NaN; }))).toThrow(/gate/);
    expect(() => validateClefWeights(mutated((w) => { w.bodyType.minProb = -0.1; }))).toThrow(/bodyType/);
    expect(() => validateClefWeights(mutated((w) => { w.confidence.scale = 0; }))).toThrow(/confidence/);
    expect(() => validateClefWeights(mutated((w) => { w.confidence.singlePhotoSpread = -1; }))).toThrow(/confidence/);
    expect(() => validateClefWeights(mutated((w) => {
      delete (w as Partial<ClefWeights>).gate;
    }))).toThrow(/gate/);
  });

  test("the shipped weights and boundary values still validate", () => {
    expect(validateClefWeights(structuredClone(DEFAULT_CLEF_WEIGHTS)).version).toBe("placeholder-0");
    const edge = mutated((w) => {
      w.gate.oneAdult = 1;
      w.bodyType.minProb = 0;
      w.confidence.singlePhotoSpread = 0;
    });
    expect(validateClefWeights(edge)).toBe(edge);
  });
});
