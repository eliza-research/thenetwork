import { describe, expect, it } from "vitest";
import type { LedgerEntry } from "../src/types.ts";
import { whatYouBuilt } from "../src/view.ts";

function attended(id: string, planId?: string): LedgerEntry {
  return {
    id, member: "m", t: 1, category: "attendance", sign: 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "plan_attended", counterparts: [], confirmedBy: [], outcome: "attended", planId },
  } as unknown as LedgerEntry;
}

describe("whatYouBuilt attendance plans", () => {
  it("an attendance entry without a plan id is not a plan showed up to", () => {
    expect(whatYouBuilt([attended("a1"), attended("a2", "  ")])).not.toContain("showed up");
    expect(whatYouBuilt([attended("a1"), attended("a2", "plan-1"), attended("a3", "plan-1")]))
      .toContain("you showed up to a plan");
  });
});
