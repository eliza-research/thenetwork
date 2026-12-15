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
    const seen: string[] = [];
    const corp2 = { sponsorship: { createCohortCard: (card: any) => { seen.push(card.city, card.tags[2]); return { ok: true, cohort: { cohortId: "c1" } }; } }, selfEvolution: { clusterDemand: (cluster: any) => { seen.push(cluster.topic); return { ok: true, proposal: {} }; } } };
    bridgeSupplyDemandToCorporation([{ ...signal, city: " Brooklyn " }] as never, corp2 as never);
    expect(seen[0]).toBe("Brooklyn");
    expect(seen[1]).toBe("Brooklyn");
    expect(seen[2]).toContain("Brooklyn");
  });
});
