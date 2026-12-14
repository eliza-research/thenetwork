import { describe, expect, test } from "vitest";
import { EngineRng } from "../src/rng.ts";

describe("core-engine-rng-chance-range", () => {
  test("core-engine-rng-chance-range", () => {
    expect(() => new EngineRng(1).chance(2)).toThrow(RangeError); expect(() => new EngineRng(1).chance(Number.NaN)).toThrow(RangeError); expect(() => new EngineRng(1).chance(-0.1)).toThrow(RangeError);
    expect(new EngineRng(1).chance(0)).toBe(false); expect(new EngineRng(1).chance(1)).toBe(true);
  });
});
