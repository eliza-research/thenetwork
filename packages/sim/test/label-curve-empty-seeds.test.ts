import { describe, expect, test } from "vitest";
import { labelCurve } from "../src/apps/slop/clefSynth.ts";

describe("labelCurve with no usable seeds", () => {
  test("an empty seed list reports finite zero taus, not NaN", () => {
    const c = labelCurve({ seeds: [], counts: [250] });
    expect(c.placeholderTau).toBe(0);
    expect(c.ceilingTau).toBe(0);
    expect(c.points).toHaveLength(1);
    expect(Number.isFinite(c.points[0]!.tau)).toBe(true);
    expect(Number.isFinite(c.points[0]!.tauSe)).toBe(true);
  });
  test("non-finite seeds are dropped before averaging", () => {
    const c = labelCurve({ seeds: [Number.NaN, Number.POSITIVE_INFINITY], counts: [] });
    expect(c.placeholderTau).toBe(0);
    expect(c.ceilingTau).toBe(0);
    expect(c.points).toEqual([]);
  });
});
