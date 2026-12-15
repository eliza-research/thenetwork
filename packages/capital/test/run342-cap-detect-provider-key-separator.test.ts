import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-provider-key-separator", () => {
  test("cap-detect-provider-key-separator", () => {
    const e = (id: string, member: string, invitee: string, provider: string) => ({ id, member, t: 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: [provider], outcome: "vouch" } }) as never;
    const flags = detectGaming([e("e1", "a|b", "i1", "c"), e("e2", "a", "i2", "b|c")], 2000);
    expect(flags.filter(f => f.kind === "vouch_ring")).toEqual([]);
  });
});
