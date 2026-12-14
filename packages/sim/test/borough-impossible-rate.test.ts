import { describe, expect, test } from "vitest";
import { boroughRatio } from "../src/apps/friends/gates.ts";
import type { FriendsMetrics } from "../src/apps/friends/metrics.ts";

const metrics = (v14: number, borough: number) => ({
  v14,
  v14ByBorough: Object.fromEntries(
    ["Manhattan", "Brooklyn", "Queens", "Bronx", "Staten Island"].map(b => [b, { n: 100, v14: borough }]),
  ),
}) as unknown as FriendsMetrics;

describe("boroughRatio impossible rates", () => {
  test("a borough rate above one is not measured as a passing ratio", () => {
    const r = boroughRatio([metrics(0.5, 1.5)], 30);
    expect(r.min).toBeNaN();
    expect(r.worstSeed).toBeNaN();
  });

  test("a negative borough rate and an overall rate above one are not measured either", () => {
    expect(boroughRatio([metrics(0.5, -0.5)], 30).min).toBeNaN();
    expect(boroughRatio([metrics(1.5, 0.75)], 30).min).toBeNaN();
  });

  test("ordinary rates keep their ratio", () => {
    const r = boroughRatio([metrics(0.5, 0.4)], 30);
    expect(r.min).toBeCloseTo(0.8);
    expect(r.worstSeed).toBeCloseTo(0.8);
  });
});
