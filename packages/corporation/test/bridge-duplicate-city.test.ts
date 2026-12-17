import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("supply-demand bridge duplicate city signals", () => {
  test("a repeated city signal creates one cohort and one proposal", () => {
    let cohorts = 0;
    let proposals = 0;
    const corp = {
      sponsorship: {
        createCohortCard: () => ({ ok: true, cohort: { cohortId: `cohort-${++cohorts}` } }),
      },
      selfEvolution: {
        clusterDemand: () => ({ ok: true, proposal: { proposalId: `proposal-${++proposals}` } }),
      },
    };
    const signal = {
      city: "nyc",
      unmatchedIntents: 30,
      belowThresholdIntents: 0,
      activeAdults: 100,
      densityTier: "dense",
      fillRate: 0.5,
    };
    const result = bridgeSupplyDemandToCorporation(
      [signal, { ...signal }, { ...signal, city: " NYC " }] as never,
      corp as never,
    );
    expect(result.processedCities).toBe(1);
    expect(result.sponsorshipCohorts).toHaveLength(1);
    expect(result.sponsorshipOpportunities).toHaveLength(1);
    expect(result.evolutionProposals).toHaveLength(1);
  });
});
