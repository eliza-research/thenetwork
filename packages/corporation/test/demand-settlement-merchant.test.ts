import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function engineWithCandidate(): DemandExchangeEngine {
  const engine = new DemandExchangeEngine({ clock: new SimClock(START_MS) });
  engine.registerMerchant("m_bistro", "Canal Street Bistro");
  engine.registerMerchant("m_gear", "Brooklyn Trail Outfitters");
  const indexed = engine.indexOrganicCandidate({
    candidateId: "cand_bistro", city: "nyc", category: "dining",
    name: "Quiet neighborhood bistro", sourceKind: "public_venue",
    summary: "Quiet neighborhood bistro with outdoor tables",
    merchantId: "m_bistro", organicQualityScore: 88,
  });
  if (!indexed.ok) throw new Error(indexed.code);
  return engine;
}

const terms = (merchantId: string, rateBps = 300) => ({
  candidateId: "cand_bistro", merchantId, rail: "StripeConnectEscrow" as const,
  rateBps, antiBriberyTosAccepted: true,
});

describe("registerSettlementContract merchant binding", () => {
  it("another merchant cannot claim or overwrite the candidate's settlement contract", () => {
    const engine = engineWithCandidate();
    const claim = engine.registerSettlementContract(terms("m_gear"));
    expect(claim.ok).toBe(false);
    if (!claim.ok) expect(claim.code).toBe("SETTLEMENT_MERCHANT_MISMATCH");
    expect(engine.getSettlementContract("cand_bistro")).toBeUndefined();

    expect(engine.registerSettlementContract(terms("m_bistro")).ok).toBe(true);
    const overwrite = engine.registerSettlementContract(terms("m_gear", 500));
    expect(overwrite.ok).toBe(false);
    if (!overwrite.ok) expect(overwrite.code).toBe("SETTLEMENT_MERCHANT_MISMATCH");
    expect(engine.getSettlementContract("cand_bistro")?.merchantId).toBe("m_bistro");
    expect(engine.getSettlementContract("cand_bistro")?.rateBps).toBe(300);
  });

  it("the owning merchant can still update its own terms", () => {
    const engine = engineWithCandidate();
    expect(engine.registerSettlementContract(terms("m_bistro", 300)).ok).toBe(true);
    expect(engine.registerSettlementContract(terms("m_bistro", 400)).ok).toBe(true);
    expect(engine.getSettlementContract("cand_bistro")?.rateBps).toBe(400);
  });
});
