import { describe, expect, test } from "vitest";
import { DEFAULT_CLEF_WEIGHTS } from "../src/packs/dating/clefWeights.ts";

describe("DEFAULT_CLEF_WEIGHTS freeze", () => {
  test("the weights, heads, calibration and gates are frozen", () => {
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.heads.face)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.heads.face.w)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.calibration.face)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.gate)).toBe(true);
    expect(() => (DEFAULT_CLEF_WEIGHTS.gate as { oneAdult: number }).oneAdult = 0).toThrow();
    expect(DEFAULT_CLEF_WEIGHTS.gate.oneAdult).toBe(0.5);
    expect(DEFAULT_CLEF_WEIGHTS.placeholder).toBe(true);
  });
});
