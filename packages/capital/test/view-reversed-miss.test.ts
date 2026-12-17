import { describe, expect, test } from "vitest";
import type { LedgerEntry } from "../src/types.ts";
import { whatYouBuilt } from "../src/view.ts";

function entry(id: string, category: string, sign: 1 | -1, extra: Record<string, unknown> = {}): LedgerEntry {
  return {
    id, member: "m", t: 1, category, sign, amount: sign, base: sign, multiplier: 1,
    provenance: { eventId: id, eventType: "plan_no_show", counterparts: [], confirmedBy: [], outcome: "x", ...extra },
  } as unknown as LedgerEntry;
}

describe("whatYouBuilt reversed misses", () => {
  test("a clawed-back no-show is not reported as a missed plan", () => {
    const missed = entry("n1", "no_show", -1);
    const clawback = entry("c1", "clawback", 1, { reverses: "n1" });
    const text = whatYouBuilt([missed, clawback], { includeMisses: true });
    expect(text).not.toContain("missed after confirming");
  });

  test("an unreversed no-show still counts, and a reversed one beside it does not", () => {
    const kept = entry("n1", "no_show", -1);
    const reversed = entry("n2", "no_show", -1);
    const clawback = entry("c1", "clawback", 1, { reverses: "n2" });
    const text = whatYouBuilt([kept, reversed, clawback], { includeMisses: true });
    expect(text).toContain("one plan was missed after confirming");
  });
});
