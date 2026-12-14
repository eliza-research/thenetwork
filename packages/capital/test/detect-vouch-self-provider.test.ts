import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";
import type { LedgerEntry } from "../src/types.ts";

const NOW = 10_000_000;
function vouch(id: string, member: string, invitee: string, confirmedBy: string[]): LedgerEntry {
  return {
    id, member, t: NOW - 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "vouch_confirmed", counterparts: [invitee], confirmedBy, outcome: "invitee active" },
  } as LedgerEntry;
}

describe("detectGaming vouch self provider", () => {
  test("the voucher confirming their own vouches is not a shared provider", () => {
    const entries = [vouch("v-1", "m", "i1", ["m"]), vouch("v-2", "m", "i2", ["m"])];
    expect(detectGaming(entries, NOW).filter(f => f.kind === "vouch_ring")).toEqual([]);
  });
  test("one outside provider confirming two invitees still flags", () => {
    const entries = [vouch("v-1", "m", "i1", ["p"]), vouch("v-2", "m", "i2", ["p", "m"])];
    const flags = detectGaming(entries, NOW).filter(f => f.kind === "vouch_ring");
    expect(flags).toHaveLength(1);
    expect(flags[0]!.members).toEqual(["i1", "i2", "m", "p"]);
  });
});
