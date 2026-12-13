import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute lane spelling", () => {
  test("a padded date lane still allows the prospect warm-invite route", () => {
    const base = {
      app: "ntwrk" as const, age: 29, qualifiedLocalCount: 3, bestInNetworkScore: 0,
      strongThreshold: 550, utilityFloor: 350, waitHours: 72,
      externalRecAllowed: false, externalProspectAllowed: true, bestExternalProspectScore: 600,
    };
    expect(evaluateOpportunityRoute({ ...base, lane: " date " }).route).toBe("external_prospect_warm_invite");
    expect(evaluateOpportunityRoute({ ...base, lane: "date" }).route).toBe("external_prospect_warm_invite");
  });
});
