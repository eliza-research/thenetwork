import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-organized-distinct-plans", () => {
  test("capital-view-organized-distinct-plans", () => {
    const entry = (id: string, planId: string) => ({ id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label: "dinner", planId } }) as never;
    expect(whatYouBuilt([entry("e1", "p1"), entry("e2", "p1")])).toContain("a dinner");
    expect(whatYouBuilt([entry("e1", "p1"), entry("e2", "p2")])).toContain("2 dinners");
  });
});
