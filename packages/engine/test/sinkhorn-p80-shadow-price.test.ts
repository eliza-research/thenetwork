import { describe, expect, test } from "vitest";
import { p80ShadowPriceOf, solveChooSiowIPFP } from "../src/sinkhorn.ts";
import type { MemberId } from "@thenetwork/core";

describe("p80 shadow price", () => {
  test("interpolates between the nearest ranks instead of landing on the maximum", () => {
    // floor(0.8 * 5) indexed the maximum (40); percentile_cont puts p80 at
    // position 0.8 * (5 - 1) = 3.2, a fifth of the way from 30 to 40.
    expect(p80ShadowPriceOf([0, 10, 20, 30, 40])).toBeCloseTo(32);
    expect(p80ShadowPriceOf([0, 10])).toBeCloseTo(8);
    expect(p80ShadowPriceOf([7])).toBe(7);
    expect(p80ShadowPriceOf([])).toBe(0);
  });

  test("the top member of a five-member market is above its p80", () => {
    const centre = "a" as MemberId;
    const leaves = ["b", "c", "d", "e"] as MemberId[];
    const res = solveChooSiowIPFP(
      leaves.map((leaf) => ({ a: centre, b: leaf, surplus: 0 })),
      new Map<MemberId, number>([
        [centre, 1],
        [leaves[0]!, 1],
        [leaves[1]!, 2],
        [leaves[2]!, 4],
        [leaves[3]!, 8],
      ]),
    );
    const sorted = [...res.shadowPrice.values()].sort((x, y) => x - y);
    expect(sorted).toHaveLength(5);
    // Distinct leaf budgets give distinct leaf prices and the centre holds
    // the unique maximum, so exactly the top quintile (one member) is above
    // the interpolated p80; the old floor index made p80 the maximum itself
    // and nobody was above it.
    expect(res.p80ShadowPrice).toBeGreaterThan(sorted[3]!);
    expect(res.p80ShadowPrice).toBeLessThan(sorted[4]!);
    expect(sorted.filter((v) => v > res.p80ShadowPrice)).toHaveLength(1);
  });
});
