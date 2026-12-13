import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";
describe("MissionsEngine promoter id trimming", () => {
  test("padded promoter id stores and reads back clean", () => {
    const engine = new MissionsEngine();
    const camp = engine.createCampaign({
      title: "Park cleanup", city: "nyc", tier1PayoutCents: 0,
      tier2D7Cents: 400, tier3D14Cents: 600, tier4D30Cents: 1000, microBoostCapCents: 4000,
    });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;
    const proof = engine.submitProof({
      proofId: "prf1", campaignId: camp.campaign.campaignId, promoterId: " promo1 ",
      promoterAge: 30, phoneNumber: "+12125550144", ftcDisclosed: true,
      sentimentConditioned: false, qrCode: "QR-1", nonce: "N-1", mediaHash: "M-1",
    });
    expect(proof.ok).toBe(true);
    if (!proof.ok) return;
    expect(proof.proof.proofId).toBe("prf1");
    expect(proof.proof.promoterId).toBe("promo1");
    expect(engine.getPromoterState("promo1").phase).toBe("MissionProofSubmitted");
  });
});
