import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute empty wait", () => {
  test("negative empty-wait days do not claim the follow-up is ready at hour zero", () => {
    const base = { app: "ntwrk", age: 30, qualifiedLocalCount: 0, bestInNetworkScore: 0, waitHours: 0 } as never;
    const neg = evaluateOpportunityRoute({ ...(base as object), emptyWaitDays: -1 } as never);
    expect(neg.route).toBe("honest_wait");
    expect(neg.reason).toBe("awaiting_supply");
    const zero = evaluateOpportunityRoute({ ...(base as object), emptyWaitDays: 0 } as never);
    expect(zero.reason).toBe("empty_intent_followup_ready");
  });
});
