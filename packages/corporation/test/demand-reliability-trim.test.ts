import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("demand reliability trimming and utility cap", () => {
  test("merchant id trims and scorer utility above 100 admits nobody", () => {
    const engine = new DemandExchangeEngine();
    const obs = engine.recordReliabilityObservation({ arm: "holdout", predictedUtilityPct: 80, privateRatingPct: 90, merchantId: " m1 " } as never);
    expect(obs.ok).toBe(true);
    if (obs.ok) expect(obs.observation.merchantId).toBe("m1");
    expect(engine.indexOrganicCandidate({ candidateId: "c1", city: "nyc", category: "dining", name: "Bistro", sourceKind: "public_venue", summary: "Quiet bistro", organicQualityScore: 88 }).ok).toBe(true);
    expect(engine.retrieveStage1Candidates({ city: "nyc", utilityScorer: () => 150 })).toHaveLength(0);
    expect(engine.retrieveStage1Candidates({ city: "nyc", utilityScorer: () => 88 })).toHaveLength(1);
  });
});
