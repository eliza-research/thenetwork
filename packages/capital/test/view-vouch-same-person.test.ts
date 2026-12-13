import { describe, expect, it } from "vitest";
import { whatYouBuilt } from "../src/view.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, counterparts: string[]): LedgerEntry => ({
  id, member: "me", t: 1, category: "vouch", sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "vouch_active", counterparts, confirmedBy: [], outcome: "vouch" },
} as unknown as LedgerEntry);

describe("whatYouBuilt vouches", () => {
  it("counts distinct people, like helped members", () => {
    expect(whatYouBuilt([entry("a", ["m1"]), entry("b", ["m1"])])).toContain("someone who is now active");
    expect(whatYouBuilt([entry("a", ["m1"]), entry("b", ["m2"])])).toContain("2 people who are now active");
  });
});
