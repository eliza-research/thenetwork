import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-vouch-provider-separator", () => {
  test("capital-detect-vouch-provider-separator", () => {
    const entry = (id: string, member: string, invitee: string, provider: string) => ({ id, member, t: 0, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: [provider], outcome: "vouch" } }) as never;
    expect(detectGaming([entry("e1", "a|b", "i1", "c"), entry("e2", "a", "i2", "b|c")], 0)).toEqual([]);
  });
});
