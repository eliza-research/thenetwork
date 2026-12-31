import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted weight guards", () => {
  test("no positive finite weight throws instead of picking the last item", () => {
    expect(() => new Rng(1).weighted([["a", 0], ["b", 0]])).toThrow("positive finite weight");
    expect(() => new Rng(1).weighted([["a", -1], ["b", Number.NaN]])).toThrow("positive finite weight");
    expect(() => new Rng(1).weighted([])).toThrow("positive finite weight");
  });

  test("zero, negative and NaN weights are never drawn", () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(new Rng(seed).weighted([["never", 0], ["only", 1], ["also-never", Number.NaN]])).toBe("only");
    }
  });

  test("huge finite weights still split by their ratio", () => {
    const picks = new Set<string>();
    for (let seed = 0; seed < 50; seed++) {
      picks.add(new Rng(seed).weighted([["a", 1e308], ["b", 1e308]]));
    }
    expect(picks).toEqual(new Set(["a", "b"]));
  });
});
