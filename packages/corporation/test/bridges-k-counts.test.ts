import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";
describe("supply-demand bridge k and counts", () => {
  test("NaN thresholds fall back and fractional counts floor once", () => {
    const cohorts: Array<Record<string, unknown>> = [];
    const corp = {
      sponsorship: { createCohortCard: (input: Record<string, unknown>) => {
        cohorts.push(input);
        return { ok: true, cohort: { cohortId: "c1" } };
      } },
      selfEvolution: { clusterDemand: () => ({ ok: false, code: "X", reason: "x" }) },
    } as never;
    const signal = { city: "nyc", unmatchedIntents: 4.9, belowThresholdIntents: 0.9,
      activeAdults: Number.NaN, densityTier: "dense", fillRate: 0.5 } as never;
    const result = bridgeSupplyDemandToCorporation([signal], corp,
      { sponsorshipMinGapK: Number.NaN, evolutionMinClusterK: Number.NaN });
    expect(result.sponsorshipOpportunities).toHaveLength(1);
    expect(result.sponsorshipOpportunities[0]?.unmetGap).toBe(5);
    expect(result.sponsorshipOpportunities[0]?.activeAdults).toBe(0);
    expect(cohorts).toHaveLength(1);
  });
});
