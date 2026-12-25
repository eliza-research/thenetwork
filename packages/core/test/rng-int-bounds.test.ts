import { describe, expect, test } from "vitest";
import { EngineRng, Rng } from "../src/rng.ts";

describe("Rng.int bounds", () => {
  test("ordinary draws stay integers in range", () => {
    const r = new Rng(42);
    for (let i = 0; i < 500; i++) {
      const v = r.int(1, 6);
      expect(Number.isInteger(v) && v >= 1 && v <= 6).toBe(true);
    }
    expect(new Rng(1).int(5, 5)).toBe(5);
  });
  test("inverted, fractional, NaN and overflow-wide ranges are refused", () => {
    expect(() => new Rng(1).int(6, 1)).toThrow(RangeError);
    expect(() => new Rng(1).int(1.5, 6)).toThrow(RangeError);
    expect(() => new Rng(1).int(NaN, 6)).toThrow(RangeError);
    // maxInclusive - min + 1 overflows to Infinity here, so the draw was Infinity.
    expect(() => new Rng(1).int(-1e308, 1e308)).toThrow(RangeError);
  });
  test("EngineRng.int refuses a non-positive or non-integer bound", () => {
    const r = new EngineRng(7);
    for (let i = 0; i < 500; i++) {
      const v = r.int(10);
      expect(Number.isInteger(v) && v >= 0 && v < 10).toBe(true);
    }
    expect(() => new EngineRng(1).int(0)).toThrow(RangeError);
    expect(() => new EngineRng(1).int(-3)).toThrow(RangeError);
    expect(() => new EngineRng(1).int(NaN)).toThrow(RangeError);
  });
});
