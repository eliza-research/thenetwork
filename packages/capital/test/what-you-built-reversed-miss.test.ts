import { describe, expect, test } from "vitest";
import type { LedgerEntry } from "../src/types.ts";
import { whatYouBuilt } from "../src/view.ts";

function entry(id: string, category: string, extra: Record<string, unknown> = {}): LedgerEntry {
  return {
    id, member: "m", t: 1, category, sign: 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "help_confirmed", counterparts: [], confirmedBy: [], outcome: "x", ...extra },
  } as unknown as LedgerEntry;
}

describe("whatYouBuilt reversed misses", () => {
  test("a no-show that a later entry reverses is not a missed plan", () => {
    const missed = entry("n1", "no_show");
    const reversal = entry("r1", "adjustment", { reverses: "n1" });
    expect(whatYouBuilt([missed, reversal], { includeMisses: true })).not.toContain("missed after confirming");
    expect(whatYouBuilt([entry("n1", "no_show"), entry("n2", "no_show"), reversal], { includeMisses: true }))
      .toContain("One plan was missed after confirming");
  });

  test("an unreversed, unforgiven no-show still counts and a forgiven one does not", () => {
    expect(whatYouBuilt([entry("n1", "no_show")], { includeMisses: true }))
      .toContain("One plan was missed after confirming");
    expect(whatYouBuilt([entry("n1", "no_show", { forgiven: true })], { includeMisses: true }))
      .not.toContain("missed after confirming");
  });
});
