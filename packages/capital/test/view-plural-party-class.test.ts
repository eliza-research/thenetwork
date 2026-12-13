import { describe, expect, it } from "vitest";
import { whatYouBuilt } from "../src/view.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, label: string): LedgerEntry => ({
  id, member: "me", t: 1, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "plan_attended", counterparts: [], confirmedBy: [], outcome: "x", label },
} as unknown as LedgerEntry);

describe("whatYouBuilt organizing plurals", () => {
  it("reads parties and classes, not partys and class", () => {
    expect(whatYouBuilt([entry("a", "party"), entry("b", "party")])).toContain("2 parties");
    expect(whatYouBuilt([entry("a", "class"), entry("b", "class")])).toContain("2 classes");
    expect(whatYouBuilt([entry("a", "dinner"), entry("b", "dinner")])).toContain("2 dinners");
  });
});
