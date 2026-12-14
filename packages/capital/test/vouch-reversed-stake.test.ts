import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, category: string, reverses?: string): LedgerEntry =>
  ({ id, member: "m1", t: 0, category, sign: 1, amount: 10, base: 10, multiplier: 1,
     provenance: { eventId: id, eventType: "x", counterparts: [], confirmedBy: [], outcome: "x", ...(reverses ? { reverses } : {}) } }) as unknown as LedgerEntry;

describe("vouchCapacity reversed stake", () => {
  test("a reversed lost stake does not shrink capacity", () => {
    const stake = entry("s1", "vouch_stake");
    const reversal = entry("r1", "clawback", "s1");
    expect(vouchCapacity([stake, reversal], 1000)).toBe(vouchCapacity([], 1000));
  });

  test("an unreversed lost stake and a reversed good vouch keep their reading", () => {
    expect(vouchCapacity([entry("s1", "vouch_stake")], 1000)).toBeLessThan(vouchCapacity([], 1000));
    const good = entry("g1", "vouch");
    const reversal = entry("r1", "clawback", "g1");
    expect(vouchCapacity([good, reversal], 1000)).toBe(vouchCapacity([], 1000));
    expect(vouchCapacity([good], 1000)).toBeGreaterThan(vouchCapacity([], 1000));
  });
});
