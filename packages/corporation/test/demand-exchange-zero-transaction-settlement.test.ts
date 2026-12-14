import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";
import { TreasuryEngine } from "../src/treasury.ts";

describe("passive settlement zero transaction", () => {
  it("rejects a zero transaction without crediting treasury or consuming the selection", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    const treasury = new TreasuryEngine({ clock });
    const dex = new DemandExchangeEngine({ clock, treasury });
    dex.registerMerchant("m_bistro", "Bistro");
    expect(
      dex.indexOrganicCandidate({
        candidateId: "cand1",
        city: "nyc",
        category: "restaurant",
        name: "Bistro",
        sourceKind: "public_venue",
        summary: "x",
        merchantId: "m_bistro",
        organicQualityScore: 90,
      }).ok,
    ).toBe(true);
    expect(
      dex.registerSettlementContract({
        candidateId: "cand1",
        merchantId: "m_bistro",
        rail: "PartnerBookingCover",
        fixedCents: 125,
        antiBriberyTosAccepted: true,
      }).ok,
    ).toBe(true);
    const sel = dex.rankStage2Candidates({
      city: "nyc",
      category: "restaurant",
      memberId: "adult1",
      memberAge: 29,
      explicitAdultOptIn: true,
      holdoutBucket: 70,
    });
    expect(sel.ok).toBe(true);
    if (!sel.ok) return;

    const zero = dex.resolvePassiveSettlement({
      selectionId: sel.selection.selectionId,
      transactionAmountCents: 0,
    });
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.code).toBe("INVALID_TRANSACTION_AMOUNT");
    expect(treasury.getState().cashCents).toBe(0);
    expect(dex.listPassiveSettlements()).toHaveLength(0);

    const real = dex.resolvePassiveSettlement({
      selectionId: sel.selection.selectionId,
      transactionAmountCents: 8_500,
    });
    expect(real.ok).toBe(true);
    if (real.ok) expect(real.netRevenueCents).toBe(125);
    expect(treasury.getState().cashCents).toBe(125);
  });
});
