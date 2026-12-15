import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("missions vestProof non-finite daysElapsed", () => {
  it("refuses NaN, Infinity, -Infinity, and unsafe integer explicitDaysElapsed without vesting", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const camp = engine.createCampaign({
      campaignId: "cmp_vest",
      title: "Verified NYC IRL Check-In Mission",
      city: "nyc",
      tier2D7Cents: 1_500,
    });
    if (!camp.ok) throw new Error(camp.code);

    const sub = engine.submitProof({
      proofId: "prf_vest",
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_vest",
      promoterAge: 29,
      phoneNumber: "+12125550119",
      ftcDisclosed: true,
      sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn",
      qrCode: "QR-VEST-1",
      nonce: "N-VEST-1",
      mediaHash: "MH-VEST-1",
      missionRewardCents: 1_500,
    });
    if (!sub.ok) throw new Error(sub.code);

    for (const badDays of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 2]) {
      const res = engine.vestProof(sub.proof.proofId, {
        retainedActive: true,
        explicitDaysElapsed: badDays,
        irlCheckInVerified: true,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_DAYS_ELAPSED");
      expect(engine.getProof(sub.proof.proofId)?.state.phase).toBe("MissionProofSubmitted");
      expect(engine.getProof(sub.proof.proofId)?.vestedAtMs).toBeNull();
    }

    const tooEarly = engine.vestProof(sub.proof.proofId, {
      retainedActive: true,
      explicitDaysElapsed: 6,
      irlCheckInVerified: true,
    });
    expect(tooEarly.ok).toBe(false);
    if (!tooEarly.ok) expect(tooEarly.code).toBe("VESTING_WINDOW_NOT_REACHED");

    const valid = engine.vestProof(sub.proof.proofId, {
      retainedActive: true,
      explicitDaysElapsed: 7,
      irlCheckInVerified: true,
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.proof.state.phase).toBe("MissionVestedD7");
      expect(valid.daysElapsed).toBe(7);
    }
    expect(engine.verifyInvariants()).toBe(true);
  });
});
