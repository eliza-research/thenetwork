import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-vouch-self-invitee", () => {
  test("capital-detect-vouch-self-invitee", () => {
    const now = 10000000; const entry = { id: "v1", member: "v", t: now - 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: "v1", eventType: "member_joined", counterparts: ["v", "i1"], confirmedBy: ["p"], outcome: "vouch" } } as never; expect(detectGaming([entry], now)).toEqual([]);
    const now2 = 10000000; const mk = (id: string, invitee: string) => ({ id, member: "v", t: now2 - 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "member_joined", counterparts: [invitee], confirmedBy: ["p"], outcome: "vouch" } }) as never; expect(detectGaming([mk("v1", "i1"), mk("v2", "i2")], now2).map(f => f.kind)).toContain("vouch_ring");
  });
});
