import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-reversed-stake", () => {
  test("cap-levers-reversed-stake", () => {
    const e = (id: string, category: string, reverses?: string) => ({ id, member: "m1", t: 1_000, category, sign: -1, amount: -1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "member_removed", counterparts: [], confirmedBy: [], outcome: "x", ...(reverses ? { reverses } : {}) } }) as never;
    expect(vouchCapacity([e("s1", "vouch_stake"), e("c1", "clawback", "s1")], 2_000)).toBe(2);
    expect(vouchCapacity([e("s1", "vouch_stake")], 2_000)).toBe(0);
  });
});
