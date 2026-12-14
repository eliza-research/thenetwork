import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("core-rng-lognormal-invalid", () => {
  test("core-rng-lognormal-invalid", () => {
    expect(() => new Rng(1).logNormal(-5, 0.5)).toThrow(RangeError); expect(() => new Rng(1).logNormal(0, 0.5)).toThrow(RangeError); expect(() => new Rng(1).logNormal(10, Number.NaN)).toThrow(RangeError);
    expect(new Rng(1).logNormal(10, 0)).toBe(10); expect(new Rng(1).logNormal(10, 0.5)).toBeGreaterThan(0);
  });
});
