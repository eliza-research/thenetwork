import { describe, expect, it } from "vitest";
import { resolvePlans } from "../src/config.ts";
import { detectCrews, type PlanOutcomeRecord } from "../src/plans.ts";

const T0 = Date.UTC(2026, 10, 7, 18, 0, 0); // a Saturday evening
const WEEK = 7 * 24 * 3600_000;

function outcome(over: Partial<PlanOutcomeRecord>): PlanOutcomeRecord {
  return {
    planId: "plan-1",
    activityId: "climbing",
    venueId: "old-venue",
    city: "nyc",
    at: T0,
    attended: ["a", "b", "c"],
    positive: ["a", "b", "c"],
    recurringWant: [],
    ...over,
  };
}

describe("detectCrews", () => {
  it("with minPlans=2 the crew takes venue/city/slot from the confirming (latest) plan", () => {
    const history = [
      outcome({}),
      outcome({ planId: "plan-2", venueId: "new-venue", city: "sf", at: T0 + WEEK }),
    ];
    const crews = detectCrews(history, [], () => false, resolvePlans({ crews: { minPlans: 2 } }));
    expect(crews).toHaveLength(1);
    expect(crews[0]).toMatchObject({ venueId: "new-venue", city: "sf", slot: { start: T0 + WEEK } });
    expect(crews[0]!.members).toEqual(["a", "b", "c"]);
  });

  it("with minPlans=1 the crew still takes venue/city/slot from its single plan", () => {
    const crews = detectCrews([outcome({})], [], () => false, resolvePlans({ crews: { minPlans: 1 } }));
    expect(crews).toHaveLength(1);
    expect(crews[0]).toMatchObject({ venueId: "old-venue", city: "nyc", slot: { start: T0 } });
  });
});
