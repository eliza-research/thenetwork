import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("core-rng-bool-invalid", () => {
  test("core-rng-bool-invalid", () => {
    expect(() => new Rng(1).bool(Number.NaN)).toThrow(RangeError); expect(() => new Rng(1).bool(2)).toThrow(RangeError); expect(() => new Rng(1).bool(-0.5)).toThrow(RangeError);
    expect(new Rng(1).bool(0)).toBe(false); expect(new Rng(1).bool(1)).toBe(true);
  });
});
