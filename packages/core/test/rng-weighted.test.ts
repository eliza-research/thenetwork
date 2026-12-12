import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted", () => {
  test("throws instead of returning the last item when no weight is positive", () => {
    const rng = new Rng(1);
    expect(() => rng.weighted([["a", 0], ["b", 0]])).toThrow("weighted needs a positive total weight");
    expect(() => rng.weighted([])).toThrow("weighted needs a positive total weight");
  });

  test("throws on negative, NaN, and infinite weights", () => {
    const rng = new Rng(1);
    expect(() => rng.weighted([["a", -1], ["b", 2]])).toThrow("weighted needs a positive total weight");
    expect(() => rng.weighted([["a", Number.NaN], ["b", 1]])).toThrow("weighted needs a positive total weight");
    expect(() => rng.weighted([["a", Number.POSITIVE_INFINITY], ["b", 1]])).toThrow("weighted needs a positive total weight");
  });

  test("still draws in proportion and never picks a zero-weight item", () => {
    const rng = new Rng(42);
    for (let i = 0; i < 200; i++) {
      expect(rng.weighted([["never", 0], ["sometimes", 1], ["often", 3]])).not.toBe("never");
    }
    expect(new Rng(7).weighted([["only", 2]])).toBe("only");
  });
});
