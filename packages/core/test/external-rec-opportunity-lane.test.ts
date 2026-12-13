import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute lane", () => {
  test("padded date lane still routes to a clarifying ask", () => {
    const input = { app: "ntwrk", age: 30, qualifiedLocalCount: 0, potentialLocalCount: 1, bestInNetworkScore: 0, waitHours: 0, canAskClarifying: true, missingCriticalFacts: true } as never;
    expect(evaluateOpportunityRoute({ ...(input as object), lane: "date" } as never).route).toBe("clarifying_ask");
    expect(evaluateOpportunityRoute({ ...(input as object), lane: " Date " } as never).route).toBe("clarifying_ask");
  });
});
