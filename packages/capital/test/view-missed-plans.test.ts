import { describe, expect, it } from "vitest";
import type { LedgerEntry } from "../src/types.ts";
import { whatYouBuilt } from "../src/view.ts";
function entry(id: string, planId: string): LedgerEntry {
  return { id, member: "m", t: 1, category: "no_show", sign: -1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "plan_no_show", counterparts: [], confirmedBy: [], outcome: "x", planId } } as unknown as LedgerEntry;
}
describe("whatYouBuilt missed plans", () => {
  it("counts one missed plan once however many entries name it", () => {
    expect(whatYouBuilt([entry("n1", "p1"), entry("n2", "p1")], { includeMisses: true })).toContain("one plan was missed");
    expect(whatYouBuilt([entry("n1", "p1"), entry("n2", "p2")], { includeMisses: true })).toContain("2 plans were missed");
  });
});
