import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("capital-levers-reversed-stake", () => {
  test("capital-levers-reversed-stake", () => {
    const at = 10000000; const stake = { id: "s1", member: "v", t: at - 1000, category: "vouch_stake", sign: -1, amount: -2, base: 2, multiplier: 1, provenance: { eventId: "s1", eventType: "abuse_confirmed", counterparts: ["i1"], confirmedBy: [], outcome: "stake" } } as never; const claw = { id: "c1", member: "v", t: at - 500, category: "clawback", sign: -1, amount: 0, base: 0, multiplier: 1, provenance: { eventId: "c1", eventType: "fraud_confirmed", counterparts: [], confirmedBy: [], outcome: "reversal", reverses: "s1" } } as never; expect(vouchCapacity([stake, claw], at)).toBe(vouchCapacity([], at));
    const at2 = 10000000; const stake2 = { id: "s1", member: "v", t: at2 - 1000, category: "vouch_stake", sign: -1, amount: -2, base: 2, multiplier: 1, provenance: { eventId: "s1", eventType: "abuse_confirmed", counterparts: ["i1"], confirmedBy: [], outcome: "stake" } } as never; expect(vouchCapacity([stake2], at2)).toBeLessThan(vouchCapacity([], at2));
  });
});
