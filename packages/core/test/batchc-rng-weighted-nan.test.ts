import { describe, expect, it } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted non-finite weights", () => {
  it("ignores NaN, infinite and negative weights instead of always returning the last item", () => {
    for (let seed = 1; seed <= 20; seed++) {
      expect(new Rng(seed).weighted([["a", 1], ["b", Number.NaN]] as const)).toBe("a");
      expect(new Rng(seed).weighted([["a", 1], ["b", Number.POSITIVE_INFINITY]] as const)).toBe("a");
      expect(new Rng(seed).weighted([["a", 1], ["b", -5]] as const)).toBe("a");
    }
  });
  it("still picks by weight", () => {
    const picks = new Set<string>();
    for (let seed = 1; seed <= 50; seed++) picks.add(new Rng(seed).weighted([["a", 1], ["b", 1]] as const));
    expect(picks).toEqual(new Set(["a", "b"]));
  });
});
