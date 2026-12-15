import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-missed-reversed", () => {
  test("cap-view-missed-reversed", () => {
    const entry = (id: string, category: string, reverses?: string) => ({ id, member: "a", t: 1, category, sign: category === "no_show" ? -1 : 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "plan_no_show", counterparts: [], confirmedBy: [], outcome: "x", ...(reverses ? { reverses } : {}) } }) as never;
    expect(whatYouBuilt([entry("n1", "no_show"), entry("c1", "clawback", "n1")], { includeMisses: true })).not.toContain("missed");
    expect(whatYouBuilt([entry("n1", "no_show")], { includeMisses: true })).toContain("missed");
  });
});
