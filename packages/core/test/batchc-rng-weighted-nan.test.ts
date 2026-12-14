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
  it("keeps the last-item fallback when every weight is unusable", () => {
    // Documented fallback, matching the pre-existing all-zero behaviour:
    // with no usable weight there is no valid choice to signal, so the
    // last item is returned rather than throwing.
    expect(new Rng(1).weighted([["a", Number.NaN], ["b", Number.POSITIVE_INFINITY], ["c", -5]] as const)).toBe("c");
    expect(new Rng(1).weighted([["a", 0], ["b", 0]] as const)).toBe("b");
  });
  it("does not overflow the total for huge finite weights", () => {
    const picks = new Set<string>();
    for (let seed = 1; seed <= 50; seed++) picks.add(new Rng(seed).weighted([["a", 1e308], ["b", 1e308]] as const));
    expect(picks).toEqual(new Set(["a", "b"]));
    let aCount = 0;
    for (let seed = 1; seed <= 300; seed++) if (new Rng(seed).weighted([["a", 1e308], ["b", 5e307]] as const) === "a") aCount++;
    expect(aCount).toBeGreaterThan(150);
    expect(aCount).toBeLessThan(250);
  });
  it("still picks by weight", () => {
    const picks = new Set<string>();
    for (let seed = 1; seed <= 50; seed++) picks.add(new Rng(seed).weighted([["a", 1], ["b", 1]] as const));
    expect(picks).toEqual(new Set(["a", "b"]));
  });
});
