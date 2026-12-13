import { describe, expect, test } from "vitest";
import { organizingReach, vouchCapacity } from "../src/levers.ts";

const abuse = [{ id: "e1", member: "m", category: "abuse", sign: -1, amount: -20, base: 20, t: 1000,
  provenance: { counterparts: [], confirmedBy: [] } }] as never;

describe("capital levers with a non-finite clock", () => {
  test("NaN at grants no vouch capacity or reach, abuse lock or not", () => {
    expect(vouchCapacity(abuse, Number.NaN)).toBe(0);
    expect(vouchCapacity([], Number.POSITIVE_INFINITY)).toBe(0);
    expect(organizingReach(abuse, Number.NaN)).toEqual({ max: 0, reservedForLowExposure: 0 });
  });
  test("a finite clock still grants base capacity to a clean member", () => {
    expect(vouchCapacity([], 1_700_000_000_000)).toBeGreaterThan(0);
    expect(organizingReach([], 1_700_000_000_000).max).toBeGreaterThan(0);
  });
});
