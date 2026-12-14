import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-reversal-sign", () => {
  test("capital-detect-reversal-sign", () => {
    const now = 10000000; const vouch = (id: string, invitee: string) => ({ id, member: "v", t: now - 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "member_joined", counterparts: [invitee], confirmedBy: ["p"], outcome: "vouch" } }) as never; const fake = { id: "fake", member: "x", t: now - 500, category: "help", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: "fake", eventType: "help_confirmed", counterparts: [], confirmedBy: [], outcome: "help", reverses: "v1" } } as never; expect(detectGaming([vouch("v1", "i1"), vouch("v2", "i2"), fake], now).map(f => f.kind)).toContain("vouch_ring");
    const now2 = 10000000; const vouch2 = (id: string, invitee: string) => ({ id, member: "v", t: now2 - 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "member_joined", counterparts: [invitee], confirmedBy: ["p"], outcome: "vouch" } }) as never; const claw = { id: "claw", member: "v", t: now2 - 500, category: "clawback", sign: -1, amount: -1, base: 1, multiplier: 1, provenance: { eventId: "claw", eventType: "fraud_confirmed", counterparts: [], confirmedBy: [], outcome: "clawback", reverses: "v1" } } as never; expect(detectGaming([vouch2("v1", "i1"), vouch2("v2", "i2"), claw], now2)).toEqual([]);
  });
});
