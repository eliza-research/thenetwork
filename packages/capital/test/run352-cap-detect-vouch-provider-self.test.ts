import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-vouch-provider-self", () => {
  test("cap-detect-vouch-provider-self", () => {
    const vouch = (id: string, invitee: string, provider: string) => ({ id, member: "a", t: 1000, category: "vouch", sign: 1, amount: 10, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: [provider], outcome: "vouch" } }) as never;
    expect(detectGaming([vouch("v1", "i1", "a"), vouch("v2", "i2", "a")], 2000)).toEqual([]);
    expect(detectGaming([vouch("v1", "i1", "b"), vouch("v2", "i2", "b")], 2000).length).toBeGreaterThan(0);
    const mixed = detectGaming([vouch("v1", "i1", "a"), vouch("v2", "i2", "b")], 2000); expect(mixed.every(f => !(f.members.filter(m => m === "a").length > 1))).toBe(true);
  });
});
