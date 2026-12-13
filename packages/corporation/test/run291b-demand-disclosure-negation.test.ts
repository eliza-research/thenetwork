import { describe, expect, it } from "vitest";
import { DemandExchangeEngine } from "../src/demand-exchange.ts";

describe("passive settlement disclosure negation", () => {
  it("refuses negated labels and still settles with the default label", () => {
    const dex = new DemandExchangeEngine();
    dex.registerMerchant("m1", "Pro Carpentry");
    expect(dex.indexOrganicCandidate({ candidateId: "c1", city: "nyc", category: "services", name: "Pro Carpentry", sourceKind: "member_vouched_pro", summary: "Member-vouched neighborhood carpenter", merchantId: "m1", organicQualityScore: 91 }).ok).toBe(true);
    expect(dex.registerSettlementContract({ candidateId: "c1", merchantId: "m1", rail: "StripeConnectEscrow", rateBps: 400, antiBriberyTosAccepted: true }).ok).toBe(true);
    const rank = dex.rankStage2Candidates({ city: "nyc", category: "services", memberId: "adult_1", memberAge: 34, explicitAdultOptIn: true, holdoutBucket: 60 });
    expect(rank.ok).toBe(true);
    if (!rank.ok) return;
    for (const disclosureLabel of ["Undisclosed opt-in referral", "Not disclosed, opt-in referral", "Disclosed but not opt-in referral"]) {
      const res = dex.resolvePassiveSettlement({ selectionId: rank.selection.selectionId, transactionAmountCents: 10_000, disclosureLabel });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("DISCLOSURE_REQUIRED");
    }
    const settled = dex.resolvePassiveSettlement({ selectionId: rank.selection.selectionId, transactionAmountCents: 10_000 });
    expect(settled.ok && settled.settled).toBe(true);
  });
});
