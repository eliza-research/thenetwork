import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-padded-vouch-provider", () => {
  test("cap-detect-padded-vouch-provider", () => {
    const mk = (id: string, invitee: string) => ({ id, member: "a", t: 1000, category: "vouch", sign: 1, base: 10, amount: 10, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: [" p "], outcome: "vouch" } }) as never;
    const flags = detectGaming([mk("1", "b"), mk("2", "c")], 2000);
    expect(flags.some(f => f.kind === "vouch_ring" && f.members.includes("p"))).toBe(true);
  });
});
