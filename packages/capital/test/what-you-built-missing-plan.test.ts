import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

const entry = (planId?: string) => ({
  id: `e-${planId ?? "none"}`, member: "m1", t: 1, category: "attendance", sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: "ev", eventType: "plan_attended", counterparts: [], confirmedBy: [], outcome: "attended", planId },
}) as never;

describe("whatYouBuilt attended plans", () => {
  test("an attendance entry without a plan id is not a plan shown up to", () => {
    expect(whatYouBuilt([entry()])).not.toContain("showed up");
    expect(whatYouBuilt([entry(), entry("p1")])).toContain("you showed up to a plan");
    expect(whatYouBuilt([entry("p1"), entry("p2")])).toContain("you showed up to 2 plans");
  });
});
