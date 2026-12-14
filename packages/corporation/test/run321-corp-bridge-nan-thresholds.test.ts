import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridge-nan-thresholds", () => {
  test("corp-bridge-nan-thresholds", () => {
    const corp = { sponsorship: { createCohortCard: () => ({ ok: false, code: "K_ANONYMITY_VIOLATION", reason: "small" }) }, selfEvolution: { clusterDemand: () => ({ ok: false, code: "X", reason: "x" }) } };
    const signal = { city: "nyc", unmatchedIntents: 10, belowThresholdIntents: 0, activeAdults: 100, densityTier: "dense", fillRate: 0.5 } as never;
    const res = bridgeSupplyDemandToCorporation([signal], corp as never, { sponsorshipMinGapK: NaN, evolutionMinClusterK: Infinity });
    expect(res.sponsorshipOpportunities).toHaveLength(1);
  });
});
