import { describe, expect, it } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("recordReliabilityObservation arm", () => {
  it("refuses an unknown arm, records a real one", () => {
    const e = new DemandExchangeEngine();
    expect(e.recordReliabilityObservation({ arm: "bogus", predictedUtilityPct: 80, privateRatingPct: 90 } as never).ok).toBe(false);
    expect(e.recordReliabilityObservation({ arm: "holdout", predictedUtilityPct: 80, privateRatingPct: 90 }).ok).toBe(true);
  });
});
