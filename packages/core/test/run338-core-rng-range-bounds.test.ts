import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("core-rng-range-bounds", () => {
  test("core-rng-range-bounds", () => {
    expect(() => new Rng(1).range(5, 1)).toThrow(RangeError); expect(() => new Rng(1).range(0, Number.NaN)).toThrow(RangeError); expect(() => new Rng(1).range(Number.NEGATIVE_INFINITY, 1)).toThrow(RangeError);
    const v = new Rng(1).range(2, 3); expect(v).toBeGreaterThanOrEqual(2); expect(v).toBeLessThan(3); expect(new Rng(1).range(2, 2)).toBe(2);
  });
});
