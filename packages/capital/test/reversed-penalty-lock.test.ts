import { describe, expect, test } from "vitest";
import { organizingReach, vouchCapacity } from "../src/levers.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, category: string, t: number, reverses?: string): LedgerEntry =>
  ({ id, member: "m1", t, category, sign: 1, amount: 1, base: 1, multiplier: 1,
     provenance: { eventId: id, eventType: "x", counterparts: [], confirmedBy: [], outcome: "x", reverses } }) as unknown as LedgerEntry;

describe("reversed penalty entries", () => {
  const abuse = entry("a1", "abuse", 0);
  const undo = entry("u1", "clawback", 1000, "a1");

  test("a reversed abuse entry no longer locks vouch capacity or reach", () => {
    expect(vouchCapacity([abuse, undo], 2000)).toBe(vouchCapacity([], 2000));
    expect(organizingReach([abuse, undo], 2000)).toEqual(organizingReach([], 2000));
  });

  test("an unreversed or not-yet-reversed penalty still locks", () => {
    expect(vouchCapacity([abuse], 2000)).toBe(0);
    expect(vouchCapacity([abuse, undo], 500)).toBe(0);
    expect(organizingReach([entry("f1", "fraud", 0)], 2000).max).toBeLessThan(organizingReach([], 2000).max);
  });
});
