import { describe, expect, it } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

const corp = {
  sponsorship: { createCohortCard: () => ({ ok: true, cohort: { cohortId: "c1" } }) },
  selfEvolution: { clusterDemand: () => ({ ok: true, proposal: { id: "p1" } }) },
} as never;
const signal = (over: Record<string, unknown>) => ({
  city: "NYC", unmatchedIntents: 20, belowThresholdIntents: 10, activeAdults: 100,
  densityTier: "dense", fillRate: 0.5, ...over,
}) as never;

describe("bridgeSupplyDemandToCorporation non-finite inputs", () => {
  it("a NaN threshold falls back to the default instead of disabling the bridge", () => {
    const r = bridgeSupplyDemandToCorporation([signal({})], corp, { sponsorshipMinGapK: NaN, evolutionMinClusterK: Infinity });
    expect(r.sponsorshipCohorts).toHaveLength(1);
    expect(r.evolutionProposals).toHaveLength(1);
  });
  it("non-finite counts do not create cohorts or proposals", () => {
    const r = bridgeSupplyDemandToCorporation([signal({ unmatchedIntents: Infinity, belowThresholdIntents: 0, activeAdults: Infinity })], corp);
    expect(r.sponsorshipCohorts).toHaveLength(0);
    expect(r.evolutionProposals).toHaveLength(0);
  });
});
