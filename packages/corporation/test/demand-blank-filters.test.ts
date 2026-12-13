import { describe, expect, it } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("demand-exchange blank filters", () => {
  it("a blank filter matches nothing, an omitted filter matches all", () => {
    const e = new DemandExchangeEngine();
    e.registerMerchant("m1", "Cafe");
    e.indexOrganicCandidate({ city: "nyc", category: "cafe", name: "Cafe", sourceKind: "public_venue", summary: "A cafe", organicQualityScore: 50 });
    expect(e.listOffers(" ")).toEqual([]);
    expect(e.getCalibrationSummary(" ").sampleCount).toBe(0);
    expect(e.listOrganicIndex({ city: " " })).toEqual([]);
    expect(e.listOrganicIndex()).toHaveLength(1);
  });
});
