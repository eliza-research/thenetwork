import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("core-rng-weighted-weights", () => {
  test("core-rng-weighted-weights", () => {
    expect(() => new Rng(1).weighted([["a", 0], ["b", 0]])).toThrow(RangeError);
    expect(() => new Rng(1).weighted([])).toThrow(RangeError);
    expect(new Rng(1).weighted([["a", 0], ["b", 1]])).toBe("b");
  });
});
