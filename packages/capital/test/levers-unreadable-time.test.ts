import { describe, expect, test } from "vitest";
import { organizingReach, vouchCapacity } from "../src/levers.ts";

const entry = (id: string, category: string, t: number) => ({
  id, member: "m1", t, category, sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: {},
}) as never;

describe("capital levers at an unreadable time", () => {
  test("vouch capacity and reach stay at their locked values", () => {
    const entries = [entry("a", "abuse", 100), entry("b", "organizing", 100)];
    expect(vouchCapacity(entries, Number.NaN)).toBe(0);
    expect(organizingReach(entries, Number.NaN)).toEqual({ max: 4, reservedForLowExposure: 0 });
    expect(vouchCapacity(entries, Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("a readable time keeps the usual readings", () => {
    const entries = [entry("a", "organizing", 100)];
    expect(vouchCapacity(entries, 200)).toBe(2);
    expect(organizingReach(entries, 200).max).toBe(8);
  });
});
