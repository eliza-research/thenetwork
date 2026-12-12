import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

function stubCorp() {
  const cohorts: unknown[] = [];
  const clusters: unknown[] = [];
  const corp = {
    sponsorship: {
      createCohortCard: (input: unknown) => {
        cohorts.push(input);
        return { ok: true, cohort: { cohortId: `coh_${cohorts.length}`, ...(input as object) } };
      },
    },
    selfEvolution: {
      clusterDemand: (input: unknown) => {
        clusters.push(input);
        return { ok: true, proposal: { proposalId: `evo_${clusters.length}` } };
      },
    },
  };
  return { corp: corp as never, cohorts: cohorts as { cohortSize: number; summary: string }[], clusters };
}
const signal = (city: string, unmatched: number, below: number, adults: number) => ({
  city, unmatchedIntents: unmatched, belowThresholdIntents: below, activeAdults: adults,
  densityTier: "dense", fillRate: 0.5,
}) as never;

describe("bridgeSupplyDemandToCorporation duplicate cities and thresholds", () => {
  test("split rows for one city aggregate past the gap threshold, once", () => {
    const { corp, cohorts } = stubCorp();
    const res = bridgeSupplyDemandToCorporation(
      [signal("nyc", 3, 0, 40), signal("nyc", 0, 3, 50)], corp);
    expect(res.processedCities).toBe(1);
    expect(cohorts).toHaveLength(1);
    expect(cohorts[0]!.cohortSize).toBe(50);
    expect(res.sponsorshipOpportunities[0]!.unmetGap).toBe(6);
  });

  test("a NaN threshold falls back to the defaults instead of disabling the bridge", () => {
    const { corp, cohorts, clusters } = stubCorp();
    bridgeSupplyDemandToCorporation([signal("sf", 30, 0, 80)], corp,
      { sponsorshipMinGapK: NaN, evolutionMinClusterK: NaN });
    expect(cohorts).toHaveLength(1);
    expect(clusters).toHaveLength(1);
  });

  test("non-finite counts are not demand", () => {
    const { corp, cohorts, clusters } = stubCorp();
    const res = bridgeSupplyDemandToCorporation([signal("la", Infinity, NaN, Infinity)], corp);
    expect(cohorts).toHaveLength(0);
    expect(clusters).toHaveLength(0);
    expect(res.sponsorshipOpportunities).toHaveLength(0);
  });
});
