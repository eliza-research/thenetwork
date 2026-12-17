import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, category: string, extra: Record<string, unknown> = {}): LedgerEntry =>
  ({ id, member: "m1", t: 0, category, sign: -1, amount: -10, base: -10, multiplier: 1,
     provenance: { eventId: id, eventType: "x", counterparts: [], confirmedBy: [], outcome: "x", ...extra } }) as unknown as LedgerEntry;

describe("vouchCapacity reversed stake", () => {
  test("a clawed-back lost stake does not shrink capacity", () => {
    const stake = entry("s1", "vouch_stake");
    const clawback = entry("c1", "clawback", { reverses: "s1" });
    expect(vouchCapacity([stake], 1000)).toBeLessThan(vouchCapacity([], 1000));
    expect(vouchCapacity([stake, clawback], 1000)).toBe(vouchCapacity([], 1000));
  });
});
