import { describe, expect, test } from "vitest";
import { organizingReach, vouchCapacity } from "../src/levers.ts";

describe("cap-levers-reversed-abuse-lock", () => {
  test("cap-levers-reversed-abuse-lock", () => {
    const entry = (id: string, category: string, reverses?: string) => ({ id, member: "m1", t: 0, category, sign: -1, amount: -1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "abuse_confirmed", counterparts: [], confirmedBy: [], outcome: "x", ...(reverses ? { reverses } : {}) } }) as never;
    expect(organizingReach([entry("a1", "abuse")], 0).max).toBe(4); expect(vouchCapacity([entry("a1", "abuse")], 0)).toBe(0);
    expect(organizingReach([entry("a1", "abuse"), entry("c1", "clawback", "a1")], 0).max).toBe(8); expect(vouchCapacity([entry("a1", "abuse"), entry("c1", "clawback", "a1")], 0)).toBe(2);
  });
});
