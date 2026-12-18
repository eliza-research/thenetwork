import { describe, expect, test } from "vitest";
import { clamp01, Rng } from "../src/rng.ts";

describe("Rng.weighted weight eligibility", () => {
  test("a zero-weight item is never picked", () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(new Rng(seed).weighted([["a", 1], ["b", 0]])).toBe("a");
    }
  });

  test("negative and NaN weights are never picked", () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(new Rng(seed).weighted([["a", 1], ["b", -5], ["c", Number.NaN]])).toBe("a");
    }
  });

  test("no positive weight throws instead of returning the last item", () => {
    expect(() => new Rng(1).weighted([["a", 0], ["b", 0]])).toThrow();
    expect(() => new Rng(1).weighted([])).toThrow();
    expect(() => new Rng(1).weighted([["a", Number.NaN]])).toThrow();
  });

  test("ordinary weighted picks still land on a listed item", () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(["a", "b"]).toContain(new Rng(seed).weighted([["a", 1], ["b", 3]]));
    }
  });
});

describe("clamp01", () => {
  test("NaN clamps to 0 instead of escaping the range", () => {
    expect(clamp01(Number.NaN)).toBe(0);
  });

  test("ordinary and infinite values are unchanged", () => {
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(0.25)).toBe(0.25);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clamp01(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});
