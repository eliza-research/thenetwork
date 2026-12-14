import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-blank-invitee", () => {
  test("cap-detect-blank-invitee", () => {
    const entry = (id: string, invitee: string) => ({ id, member: "voucher", t: 0, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: ["provider"], outcome: "x" } }) as never;
    expect(detectGaming([entry("v1", "invitee1"), entry("v2", "")], 0)).toEqual([]);
    expect(detectGaming([entry("v1", "invitee1"), entry("v2", "invitee2")], 0).some(f => f.kind === "vouch_ring")).toBe(true);
  });
});
