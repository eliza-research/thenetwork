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
  it("huge finite counts sum to a finite capped gap", () => {
    const summaries: string[] = [];
    const capturing = {
      sponsorship: { createCohortCard: (a: { summary: string }) => { summaries.push(a.summary); return { ok: true, cohort: { cohortId: "c1" } }; } },
      selfEvolution: { clusterDemand: (a: { summary: string; clusterSize: number }) => { summaries.push(a.summary); expect(Number.isFinite(a.clusterSize)).toBe(true); return { ok: true, proposal: { id: "p1" } }; } },
    } as never;
    const r = bridgeSupplyDemandToCorporation([signal({ unmatchedIntents: 1e308, belowThresholdIntents: 1e308, activeAdults: 1e308 })], capturing);
    expect(r.sponsorshipOpportunities).toHaveLength(1);
    expect(Number.isFinite(r.sponsorshipOpportunities[0]!.unmetGap)).toBe(true);
    expect(Number.isFinite(r.sponsorshipOpportunities[0]!.activeAdults)).toBe(true);
    for (const s of summaries) expect(s).not.toContain("Infinity");
  });
});
