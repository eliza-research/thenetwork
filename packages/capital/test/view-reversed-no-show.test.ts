import { describe, expect, it } from "vitest";
import type { LedgerEntry } from "../src/types.ts";
import { whatYouBuilt } from "../src/view.ts";

function entry(id: string, category: string, extra: Record<string, unknown> = {}): LedgerEntry {
  return {
    id, member: "m", t: 1, category, sign: category === "no_show" ? -1 : 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "plan_no_show", counterparts: [], confirmedBy: [], outcome: "x", ...extra },
  } as unknown as LedgerEntry;
}

describe("whatYouBuilt reversed no-show", () => {
  it("does not count a no-show that a later entry reverses", () => {
    const missed = entry("n1", "no_show");
    const reversal = entry("c1", "clawback", { reverses: "n1" });
    const text = whatYouBuilt([missed, reversal], { includeMisses: true });
    expect(text).not.toContain("missed after confirming");
  });
  it("still counts a no-show that stands", () => {
    const text = whatYouBuilt([entry("n1", "no_show"), entry("n2", "no_show")], { includeMisses: true });
    expect(text).toContain("2 plans were missed after confirming");
  });
});
