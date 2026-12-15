import { expect, test } from "vitest";
import { boroughRatio } from "../src/apps/friends/gates.ts";
import type { FriendsMetrics } from "../src/apps/friends/metrics.ts";

const seed = (boroughs: Record<string, { n: number; v14: number }>) =>
  ({ v14: 0.5, v14ByBorough: boroughs }) as unknown as FriendsMetrics;

test("a borough absent from one seed still reports its measured ratio", () => {
  const r = boroughRatio([
    seed({ Manhattan: { n: 60, v14: 0.25 } }),
    seed({}),
  ], 30);
  // The absent seed used to count as n=0 and a NaN rate, so the pooled
  // ratio was NaN although Manhattan was measured at 0.25 / 0.5.
  expect(r.min).toBeCloseTo(0.5);
  expect(r.worst).toBe("Manhattan");
});
