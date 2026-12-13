import { describe, expect, test } from "vitest";
import { EngineRng } from "../src/rng.ts";
describe("EngineRng bounds", () => {
  test("invalid bounds throw and valid draws stay in range", () => {
    const rng = new EngineRng(42);
    expect(() => rng.int(0)).toThrow(RangeError);
    expect(() => rng.int(2.5)).toThrow(RangeError);
    expect(() => rng.range(5, 1)).toThrow(RangeError);
    expect(() => rng.chance(Number.NaN)).toThrow(RangeError);
    for (let i = 0; i < 50; i++) {
      const v = rng.int(3);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(3);
    }
    expect(rng.chance(1)).toBe(true);
    expect(rng.chance(0)).toBe(false);
  });
});
