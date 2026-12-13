import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("mission proof field trimming", () => {
  test("city, invoice and DTMF code are stored trimmed", () => {
    const engine = new MissionsEngine();
    const camp = engine.createCampaign({ title: "NYC check-in", city: "nyc", tier1PayoutCents: 0, tier2D7Cents: 1500 });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;
    const sub = engine.submitProof({
      campaignId: camp.campaign.campaignId, promoterId: "promo_1", promoterAge: 29,
      phoneNumber: "+12125550112", ftcDisclosed: true, sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn", city: " nyc ", stripeInvoiceId: " inv_1 ", dtmfCallbackCode: " 1234 ",
      qrCode: "QR-1", nonce: "N-1", mediaHash: "MH-1", missionRewardCents: 1500,
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;
    expect(sub.proof.city).toBe("nyc");
    expect(sub.proof.stripeInvoiceId).toBe("inv_1");
    expect(sub.proof.dtmfCallbackCode).toBe("1234");
  });
});
