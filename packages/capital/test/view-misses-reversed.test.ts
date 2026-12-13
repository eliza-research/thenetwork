import { describe, expect, it } from "vitest";
import { whatYouBuilt } from "../src/view.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, category: string, extra: object = {}): LedgerEntry => ({
  id, member: "me", t: 1, category, sign: category === "no_show" ? -1 : 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "plan_attended", counterparts: [], confirmedBy: [], outcome: "x", ...extra },
} as unknown as LedgerEntry);

describe("whatYouBuilt misses", () => {
  it("leaves a reversed no-show out of the miss count", () => {
    const text = whatYouBuilt([entry("miss", "no_show"), entry("undo", "review", { reverses: "miss" })], { includeMisses: true });
    expect(text).not.toContain("missed after confirming");
    expect(whatYouBuilt([entry("miss", "no_show")], { includeMisses: true })).toContain("one plan was missed");
  });
});
