import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute supply gap", () => {
  test("infinite pocket count does not trigger hybrid, five pockets do", () => {
    const base = { app: "friends", age: 30, qualifiedLocalCount: 0, bestInNetworkScore: 0, waitHours: 0, canPublishExternalEvent: true, anchorOptIn: true } as never;
    expect(evaluateOpportunityRoute({ ...(base as object), supplyGapPocketCount: Number.POSITIVE_INFINITY } as never).route).toBe("honest_wait");
    expect(evaluateOpportunityRoute({ ...(base as object), supplyGapPocketCount: 5 } as never).route).toBe("hybrid_external_event");
  });
});
