import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridges-duplicate-city", () => {
  test("corp-bridges-duplicate-city", () => {
    let cohorts = 0; const corp = { sponsorship: { createCohortCard: () => ({ ok: true, cohort: { cohortId: `c${++cohorts}` } }) }, selfEvolution: { clusterDemand: () => ({ ok: true, proposal: {} }) } }; const sig = { city: "NYC", unmatchedIntents: 30, belowThresholdIntents: 0, activeAdults: 40, densityTier: "dense", fillRate: 0.5 }; const res = bridgeSupplyDemandToCorporation([sig, { ...sig, city: " nyc " }] as never, corp as never); expect(res.sponsorshipCohorts).toHaveLength(1); expect(res.evolutionProposals).toHaveLength(1);
    let cohorts2 = 0; const corp2 = { sponsorship: { createCohortCard: () => ({ ok: true, cohort: { cohortId: `c${++cohorts2}` } }) }, selfEvolution: { clusterDemand: () => ({ ok: true, proposal: {} }) } }; const res2 = bridgeSupplyDemandToCorporation([sig, { ...sig, city: "SF" }] as never, corp2 as never); expect(res2.sponsorshipCohorts).toHaveLength(2);
  });
});
