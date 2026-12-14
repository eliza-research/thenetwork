import { describe, expect, test } from "vitest";
import { DEFAULT_CLEF_WEIGHTS, validateClefWeights } from "../src/packs/dating/clefWeights.ts";

describe("eng-clef-weights-gate-confidence", () => {
  test("eng-clef-weights-gate-confidence", () => {
    const bad = structuredClone(DEFAULT_CLEF_WEIGHTS); bad.gate.oneAdult = 2; expect(() => validateClefWeights(bad)).toThrow(); const bad2 = structuredClone(DEFAULT_CLEF_WEIGHTS); bad2.confidence.scale = Number.NaN; expect(() => validateClefWeights(bad2)).toThrow();
    expect(validateClefWeights(structuredClone(DEFAULT_CLEF_WEIGHTS)).version).toBe(DEFAULT_CLEF_WEIGHTS.version);
  });
});
