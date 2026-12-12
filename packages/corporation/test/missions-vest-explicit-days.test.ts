import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("missions vesting explicit days", () => {
  it("Infinity/NaN explicitDaysElapsed do not vest on day zero", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const camp = engine.createCampaign({ title: "Verified NYC IRL Check-In Mission", city: "nyc", tier2D7Cents: 1_500 });
    if (!camp.ok) throw new Error(camp.code);
    const sub = engine.submitProof({
      campaignId: camp.campaign.campaignId, promoterId: "promo_1", promoterAge: 29,
      phoneNumber: "+12125550112", ftcDisclosed: true, sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn", qrCode: "QR-1", nonce: "N-1", mediaHash: "MH-1",
      missionRewardCents: 1_500,
    });
    if (!sub.ok) throw new Error(sub.code);
    for (const days of [Infinity, NaN]) {
      const res = engine.vestProof(sub.proof.proofId, {
        retainedActive: true, explicitDaysElapsed: days, irlCheckInVerified: true,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_DAYS_ELAPSED");
    }
    expect(engine.getPromoterState("promo_1").phase).toBe("MissionProofSubmitted");
    const ok = engine.vestProof(sub.proof.proofId, {
      retainedActive: true, explicitDaysElapsed: 7, irlCheckInVerified: true,
    });
    expect(ok.ok).toBe(true);
  });
});
