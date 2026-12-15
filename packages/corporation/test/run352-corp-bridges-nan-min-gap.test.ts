import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";

describe("corp-bridges-nan-min-gap", () => {
  test("corp-bridges-nan-min-gap", () => {
    const corp = { sponsorship: { createCohortCard: () => ({ ok: false, code: "K_ANONYMITY_VIOLATION", reason: "small" }) }, selfEvolution: { clusterDemand: () => ({ ok: false, code: "X", reason: "x" }) } } as never;
    const signal = { city: "sf", unmatchedIntents: 5, belowThresholdIntents: 0, activeAdults: 30, densityTier: "dense", fillRate: 0.5 } as never;
    const result = bridgeSupplyDemandToCorporation([signal], corp, { sponsorshipMinGapK: Number.NaN });
    expect(result.sponsorshipOpportunities.length).toBe(1);
  });
});
