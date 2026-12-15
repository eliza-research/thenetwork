import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridge-blank-city", () => {
  test("corp-bridge-blank-city", () => {
    let cohorts = 0; let clusters = 0;
    const corp = { sponsorship: { createCohortCard: () => { cohorts += 1; return { ok: true, cohort: { cohortId: "c1" } }; } }, selfEvolution: { clusterDemand: () => { clusters += 1; return { ok: true, proposal: {} }; } } };
    const signal = { city: "  ", unmatchedIntents: 100, belowThresholdIntents: 0, activeAdults: 100, densityTier: "dense", fillRate: 0.5 };
    const res = bridgeSupplyDemandToCorporation([signal] as never, corp as never);
    expect(cohorts).toBe(0);
    expect(clusters).toBe(0);
    expect(res.sponsorshipOpportunities).toHaveLength(0);
  });
});
