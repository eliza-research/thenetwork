import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-vouch-zero-amount", () => {
  test("cap-levers-vouch-zero-amount", () => {
    const mk = (id: string, amount: number) => ({ id, member: "m", t: 1, category: "vouch", sign: 1, amount, base: 10, multiplier: 0, provenance: { eventId: id, eventType: "value_received", counterparts: [id + "-invitee"], confirmedBy: [], outcome: "vouch" } }) as never; expect(vouchCapacity([mk("a", 0), mk("b", 0)], 1000)).toBe(2);
    expect(vouchCapacity([mk("a", 10)], 1000)).toBeGreaterThan(2);
  });
});
