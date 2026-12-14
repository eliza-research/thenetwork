import { describe, expect, test } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
describe("DemandExchangeEngine selection/contract trimming", () => {
  test("padded ids find the contract, selection and settlement", () => {
    const engine = new DemandExchangeEngine();
    engine.registerMerchant("m1", "Cafe");
    expect(engine.indexOrganicCandidate({
      candidateId: "cand1", city: "nyc", category: "cafe", name: "Bleecker Roasters",
      sourceKind: "public_venue", summary: "Neighborhood cafe", organicQualityScore: 90,
    }).ok).toBe(true);
    expect(engine.registerSettlementContract({
      candidateId: " cand1 ", merchantId: " m1 ", rail: "StripeConnectEscrow",
      rateBps: 400, antiBriberyTosAccepted: true,
    }).ok).toBe(true);
    expect(engine.getSettlementContract(" cand1 ")?.merchantId).toBe("m1");
    const ranked = engine.rankStage2Candidates({
      selectionId: "sel1", city: "nyc", memberAge: 30, holdoutBucket: 25, explicitAdultOptIn: true,
    });
    expect(ranked.ok).toBe(true);
    expect(engine.getSelection(" sel1 ")?.selectionId).toBe("sel1");
    const settled = engine.resolvePassiveSettlement({
      selectionId: " sel1 ", transactionAmountCents: 10000, explicitAdultOptIn: true,
    });
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settled.settled).toBe(true);
  });
});
