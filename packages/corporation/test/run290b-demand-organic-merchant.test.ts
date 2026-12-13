import { describe, expect, it } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("indexOrganicCandidate merchant/kind", () => {
  it("refuses unknown merchant and paid kind, accepts a registered link", () => {
    const e = new DemandExchangeEngine();
    const base = { city: "nyc", category: "dining", name: "Bistro", sourceKind: "public_venue" as const, summary: "Quiet bistro", organicQualityScore: 88 };
    expect(e.indexOrganicCandidate({ ...base, merchantId: "ghost" }).ok).toBe(false);
    expect(e.indexOrganicCandidate({ ...base, sourceKind: "paid_ad" as never }).ok).toBe(false);
    e.registerMerchant("m1", "Cafe");
    expect(e.indexOrganicCandidate({ ...base, merchantId: "m1" }).ok).toBe(true);
    expect(e.indexOrganicCandidate(base).ok).toBe(true);
  });
});
