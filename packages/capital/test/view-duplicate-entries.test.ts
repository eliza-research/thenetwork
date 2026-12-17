import { describe, expect, it } from "vitest";
import type { LedgerEntry } from "../src/types.ts";
import { whatYouBuilt } from "../src/view.ts";

function entry(id: string, category: string, extra: Record<string, unknown> = {}): LedgerEntry {
  return {
    id, member: "m", t: 1, category, sign: 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "help_confirmed", counterparts: [], confirmedBy: [], outcome: "x", ...extra },
  } as unknown as LedgerEntry;
}

describe("whatYouBuilt duplicate entries", () => {
  it("counts a duplicated entry id once", () => {
    const vouch = entry("v1", "vouch");
    const organized = entry("o1", "organizing", { label: "climbing night" });
    const missed = entry("n1", "no_show");
    const text = whatYouBuilt([vouch, vouch, organized, organized, missed, missed], { includeMisses: true });
    expect(text).toContain("vouched for someone who is now active");
    expect(text).toContain("organized a climbing night");
    expect(text).toContain("one plan was missed");
  });
  it("distinct entries still count separately", () => {
    expect(whatYouBuilt([entry("v1", "vouch"), entry("v2", "vouch")])).toContain("vouched for 2 people");
  });
});
