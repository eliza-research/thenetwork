import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridges-nan-signal-counts", () => {
  test("corp-bridges-nan-signal-counts", () => {
    const corp = { sponsorship: { createCohortCard: () => ({ ok: false, code: "K_ANONYMITY_VIOLATION", reason: "small" }) }, selfEvolution: { clusterDemand: () => ({ ok: false, code: "X", reason: "r" }) } } as never; const signal = { city: "nyc", unmatchedIntents: Number.NaN, belowThresholdIntents: 30, activeAdults: 100, densityTier: "dense", fillRate: 0.5 } as never; const res = bridgeSupplyDemandToCorporation([signal], corp); expect(res.sponsorshipOpportunities).toHaveLength(1); expect(res.sponsorshipOpportunities[0]?.unmetGap).toBe(30);
    const corp2 = { sponsorship: { createCohortCard: () => ({ ok: false, code: "K_ANONYMITY_VIOLATION", reason: "small" }) }, selfEvolution: { clusterDemand: () => ({ ok: false, code: "X", reason: "r" }) } } as never; const signal2 = { city: "nyc", unmatchedIntents: 10, belowThresholdIntents: 20, activeAdults: 100, densityTier: "dense", fillRate: 0.5 } as never; expect(bridgeSupplyDemandToCorporation([signal2], corp2).sponsorshipOpportunities[0]?.unmetGap).toBe(30);
  });
});
