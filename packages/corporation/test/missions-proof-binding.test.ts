import { describe, expect, it } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("missions proof identity binding", () => {
  it("an old proof cannot vest, release, or revoke the promoter's next mission", () => {
    const clock = new SimClock(START_MS);
    const engine = new MissionsEngine({ clock });
    const camp = engine.createCampaign({ title: "Verified NYC IRL Check-In Mission", city: "nyc", tier2D7Cents: 1_500 });
    if (!camp.ok) throw new Error(camp.code);
    const submit = (n: number) => engine.submitProof({
      campaignId: camp.campaign.campaignId, promoterId: "promo_1", promoterAge: 29,
      phoneNumber: "+12125550112", ftcDisclosed: true, sentimentConditioned: false,
      proofKind: "ProofIrlCheckIn", qrCode: `QR-${n}`, nonce: `N-${n}`, mediaHash: `MH-${n}`,
      missionRewardCents: 1_500,
    });
    const first = submit(1);
    if (!first.ok) throw new Error(first.code);
    clock.advance(7 * DAY);
    expect(engine.vestProof(first.proof.proofId, { retainedActive: true, irlCheckInVerified: true }).ok).toBe(true);
    expect(engine.releasePayout(first.proof.proofId).ok).toBe(true);

    const second = submit(2);
    if (!second.ok) throw new Error(second.code);
    for (const res of [
      engine.vestProof(first.proof.proofId, { retainedActive: true, explicitDaysElapsed: 30, irlCheckInVerified: true }),
      engine.releasePayout(first.proof.proofId),
      engine.revokeProof(first.proof.proofId),
    ]) {
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("PROOF_NOT_ACTIVE");
    }
    // The second mission is untouched and still vests under its own proof id.
    expect(engine.getProof(second.proof.proofId)?.state.phase).toBe("MissionProofSubmitted");
    clock.advance(7 * DAY);
    expect(engine.vestProof(second.proof.proofId, { retainedActive: true, irlCheckInVerified: true }).ok).toBe(true);
    expect(engine.releasePayout(second.proof.proofId).ok).toBe(true);
  });
});
