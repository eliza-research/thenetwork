import { describe, expect, it } from "vitest";
import { detectGaming } from "../src/detect.ts";
import type { LedgerEntry } from "../src/types.ts";

const NOW = 10_000_000;
function vouch(id: string, counterparts: string[], confirmedBy: string[]): LedgerEntry {
  return {
    id, member: "a", t: NOW - 1000, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "vouch", counterparts, confirmedBy, outcome: "vouch" },
  } as LedgerEntry;
}

describe("detectGaming vouch_ring shared-provider arm", () => {
  it("does not flag when the voucher is their own provider", () => {
    expect(detectGaming([vouch("v1", ["b", "c"], ["a"])], NOW)).toEqual([]);
  });

  it("does not count the voucher or the provider as an invitee", () => {
    expect(detectGaming([vouch("v1", ["b", "a"], ["p"])], NOW)).toEqual([]);
    expect(detectGaming([vouch("v1", ["b", "p"], ["p"])], NOW)).toEqual([]);
  });

  it("still flags one provider confirming two real invitees", () => {
    const flags = detectGaming([vouch("v1", ["b"], ["p"]), vouch("v2", ["c"], ["p"])], NOW);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.kind).toBe("vouch_ring");
    expect(flags[0]!.members).toEqual(["a", "b", "c", "p"]);
    expect(flags[0]!.evidence.sharedProviderInvitees).toBe(2);
  });
});
