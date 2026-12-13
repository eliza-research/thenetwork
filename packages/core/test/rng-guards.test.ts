import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";
describe("rng guards", () => {
  test("weighted, int and bool guards", () => {
    const rng = new Rng(42);
    expect(() => rng.weighted([])).toThrow(RangeError);
    expect(() => rng.weighted([["a", 0], ["b", 0]])).toThrow(RangeError);
    expect(() => rng.weighted([["a", -1], ["b", 2]])).toThrow(RangeError);
    expect(() => rng.int(5, 2)).toThrow(RangeError);
    expect(() => rng.int(1.5, 3)).toThrow(RangeError);
    expect(() => rng.bool(Number.NaN)).toThrow(RangeError);
    expect(rng.int(2, 2)).toBe(2);
  });
});
