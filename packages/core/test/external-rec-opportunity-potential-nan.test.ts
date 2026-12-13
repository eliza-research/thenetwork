import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute potential count", () => {
  test("NaN potential count does not block clarifying when qualified locals exist", () => {
    const base = { app: "ntwrk", age: 30, bestInNetworkScore: 0, waitHours: 0, canAskClarifying: true, missingCriticalFacts: true } as never;
    const nan = evaluateOpportunityRoute({ ...(base as object), qualifiedLocalCount: 2, potentialLocalCount: Number.NaN } as never);
    expect(nan.route).toBe("clarifying_ask");
    const none = evaluateOpportunityRoute({ ...(base as object), qualifiedLocalCount: 0, potentialLocalCount: 0 } as never);
    expect(none.route).toBe("honest_wait");
  });
});
