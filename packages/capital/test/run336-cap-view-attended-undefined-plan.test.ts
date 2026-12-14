import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-attended-undefined-plan", () => {
  test("cap-view-attended-undefined-plan", () => {
    const entry = (id: string, planId?: string) => ({ id, member: "a", t: 1, category: "attendance", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "plan_attended", counterparts: [], confirmedBy: [], outcome: "attended", planId } }) as never;
    expect(whatYouBuilt([entry("e1")])).not.toContain("showed up");
    expect(whatYouBuilt([entry("e1", "p1"), entry("e2")])).toContain("a plan");
  });
});
