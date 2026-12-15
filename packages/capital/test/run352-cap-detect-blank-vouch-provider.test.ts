import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-blank-vouch-provider", () => {
  test("cap-detect-blank-vouch-provider", () => {
    const vouch = (id: string, invitee: string, provider: string) => ({ id, member: "a", t: 1000, category: "vouch", sign: 1, amount: 10, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: [provider], outcome: "vouch" } }) as never;
    expect(detectGaming([vouch("v1", "i1", ""), vouch("v2", "i2", "")], 2000)).toEqual([]);
    expect(detectGaming([vouch("v1", "i1", "b"), vouch("v2", "i2", "b")], 2000).length).toBeGreaterThan(0);
    expect(detectGaming([vouch("v1", "i1", " b "), vouch("v2", "i2", "b")], 2000).length).toBeGreaterThan(0);
  });
});
