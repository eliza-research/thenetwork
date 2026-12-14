import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("capital-view-attendance-missing-plan", () => {
  test("capital-view-attendance-missing-plan", () => {
    const e = { id: "e1", member: "m1", t: 1, category: "attendance", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: "ev1", eventType: "plan_attended", counterparts: [], confirmedBy: [], outcome: "attended" } };
    expect(whatYouBuilt([e] as never)).not.toContain("showed up");
    expect(whatYouBuilt([{ ...e, provenance: { ...e.provenance, planId: "p1" } }] as never)).toContain("showed up to a plan");
  });
});
