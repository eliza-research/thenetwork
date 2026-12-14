import { describe, expect, test } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { createPlatformErasureBridge } from "../src/bridges.ts";
import { ComputePoolEngine, computeProofOfWorkDigest } from "../src/compute-pool.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { MissionsEngine } from "../src/missions.ts";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";
import { DEFAULT_AI_DISCLOSURE_TEXT, VideoOutreachEngine } from "../src/video-outreach.ts";

const START_MS = Date.parse("2026-11-25T12:00:00Z");

describe("Post-admission suppression, GDPR erasure, and minor re-checks across corporation engines", () => {
  test("VideoOutreachEngine halts and blocks disclosure or connection after suppression, erasure, or minor signal", async () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const modelFlywheel = new ModelFlywheelEngine({ clock, ageAuthority });
    const erasure = createPlatformErasureBridge({ clock, modelFlywheel, ageAuthority });
    const video = new VideoOutreachEngine({ clock, ageAuthority });

    expect(
      video.scheduleCall({
        callId: "call_suppressed_before_disc",
        counterpartyName: "Dana Prospect",
        counterpartyId: "person_dana",
        counterpartyContact: "dana@prospect.io",
        kind: "OutreachSalesB2B",
        relationship: "PreExistingWarm",
        accreditedVerified: false,
        recipientAge: 30,
        isB2BContact: true,
        hasExplicitOptIn: true,
        onSuppressionList: false,
      }).ok,
    ).toBe(true);

    video.addToSuppressionList("dana@prospect.io");
    const discBlocked = video.deliverDisclosure("call_suppressed_before_disc", DEFAULT_AI_DISCLOSURE_TEXT);
    expect(discBlocked.ok).toBe(false);
    if (!discBlocked.ok) expect(discBlocked.code).toBe("SUPPRESSION_LIST_BLOCKED");
    expect(video.getCall("call_suppressed_before_disc")?.state.phase).toBe("CallHalted");

    expect(
      video.scheduleCall({
        callId: "call_erased_before_connect",
        counterpartyName: "Evan Prospect",
        counterpartyId: "person_evan",
        counterpartyContact: "evan@prospect.io",
        kind: "OutreachSalesB2B",
        relationship: "PreExistingWarm",
        accreditedVerified: false,
        recipientAge: 32,
        isB2BContact: true,
        hasExplicitOptIn: true,
        onSuppressionList: false,
      }).ok,
    ).toBe(true);
    expect(video.deliverDisclosure("call_erased_before_connect", DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);

    await erasure.erasePerson("person_evan");
    const connErased = video.connectCall("call_erased_before_connect", 400);
    expect(connErased.ok).toBe(false);
    if (!connErased.ok) expect(connErased.code).toBe("PERSON_BARRED");
    expect(video.getCall("call_erased_before_connect")?.state.phase).toBe("CallHalted");
    expect(video.getCall("call_erased_before_connect")?.state.spentCents).toBe(0);

    expect(
      video.scheduleCall({
        callId: "call_minor_before_connect",
        counterpartyName: "Fay Prospect",
        counterpartyId: "person_fay",
        counterpartyContact: "fay@prospect.io",
        kind: "OutreachSalesB2B",
        relationship: "PreExistingWarm",
        accreditedVerified: false,
        recipientAge: 25,
        isB2BContact: true,
        hasExplicitOptIn: true,
        onSuppressionList: false,
      }).ok,
    ).toBe(true);
    expect(video.deliverDisclosure("call_minor_before_connect", DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);
    ageAuthority.flagMinorSignal("person_fay");
    const connMinor = video.connectCall("call_minor_before_connect", 400);
    expect(connMinor.ok).toBe(false);
    if (!connMinor.ok) expect(connMinor.code).toBe("MINOR_SIGNAL_BLOCKED");
    expect(video.getCall("call_minor_before_connect")?.state.phase).toBe("CallHalted");
    expect(video.verifyInvariants()).toBe(true);
  });

  test("HiringComplianceEngine blocks notice advancement and matching after erasure or minor discovery", async () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const modelFlywheel = new ModelFlywheelEngine({ clock, ageAuthority });
    const erasure = createPlatformErasureBridge({ clock, modelFlywheel, ageAuthority });

    const hiringA = new HiringComplianceEngine({ clock, ageAuthority });
    hiringA.recordLl144AuditDirect({ auditorName: "AuditCo", auditCurrent: true, impactRatioBps: 9000 });
    expect(hiringA.deliverCandidateAedtNotice({ candidateId: "cand_erased", candidateAge: 28 }).ok).toBe(true);
    await erasure.erasePerson("cand_erased");
    clock.advance(16 * DAY);
    const advBlocked = hiringA.advanceCandidateNoticeWindow("cand_erased");
    expect(advBlocked.ok).toBe(false);
    if (!advBlocked.ok) expect(advBlocked.code).toBe("PERSON_BARRED");
    expect(hiringA.verifyInvariants()).toBe(true);

    const hiringB = new HiringComplianceEngine({ clock, ageAuthority });
    hiringB.recordLl144AuditDirect({ auditorName: "AuditCo", auditCurrent: true, impactRatioBps: 9000 });
    expect(hiringB.deliverCandidateAedtNotice({ candidateId: "cand_minor", candidateAge: 27 }).ok).toBe(true);
    clock.advance(16 * DAY);
    expect(hiringB.advanceCandidateNoticeWindow("cand_minor").ok).toBe(true);
    ageAuthority.flagMinorSignal("cand_minor");
    const matchBlocked = hiringB.recordCandidateMatch({
      candidateId: "cand_minor",
      roleId: "role_1",
      viaAedt: true,
    });
    expect(matchBlocked.ok).toBe(false);
    if (!matchBlocked.ok) expect(matchBlocked.code).toBe("MINOR_SIGNAL_BLOCKED");
    expect(hiringB.listMatches()).toHaveLength(0);
    expect(hiringB.verifyInvariants()).toBe(true);
  });

  test("MissionsEngine blocks vesting and payout release after erasure or minor discovery", async () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const modelFlywheel = new ModelFlywheelEngine({ clock, ageAuthority });
    const erasure = createPlatformErasureBridge({ clock, modelFlywheel, ageAuthority });
    const missions = new MissionsEngine({ clock, ageAuthority });

    expect(
      missions.createCampaign({
        campaignId: "camp_1",
        title: "NYC Event Promo",
        city: "nyc",
        tier1PayoutCents: 0,
        tier2D7Cents: 500,
        tier3D14Cents: 1000,
        tier4D30Cents: 1500,
      }).ok,
    ).toBe(true);

    const prfA = missions.submitProof({
      campaignId: "camp_1",
      promoterId: "prom_erased",
      promoterAge: 26,
      phoneNumber: "+12125550199",
      phoneLineType: "mobile",
      ftcDisclosed: true,
      sentimentConditioned: false,
      qrCode: "qr_a",
      nonce: "nonce_a",
      mediaHash: "hash_a",
      missionRewardCents: 3000,
    });
    expect(prfA.ok).toBe(true);
    if (!prfA.ok) return;

    await erasure.erasePerson("prom_erased");
    clock.advance(15 * DAY);
    const vestBlocked = missions.vestProof(prfA.proof.proofId, { retainedActive: true, irlCheckInVerified: true });
    expect(vestBlocked.ok).toBe(false);
    if (!vestBlocked.ok) expect(vestBlocked.code).toBe("PERSON_BARRED");

    const prfB = missions.submitProof({
      campaignId: "camp_1",
      promoterId: "prom_minor",
      promoterAge: 25,
      phoneNumber: "+12125550198",
      phoneLineType: "mobile",
      ftcDisclosed: true,
      sentimentConditioned: false,
      qrCode: "qr_b",
      nonce: "nonce_b",
      mediaHash: "hash_b",
      missionRewardCents: 3000,
    });
    expect(prfB.ok).toBe(true);
    if (!prfB.ok) return;

    clock.advance(15 * DAY);
    expect(missions.vestProof(prfB.proof.proofId, { retainedActive: true, irlCheckInVerified: true }).ok).toBe(true);
    ageAuthority.flagMinorSignal("prom_minor");
    const payBlocked = missions.releasePayout(prfB.proof.proofId);
    expect(payBlocked.ok).toBe(false);
    if (!payBlocked.ok) {
      expect(payBlocked.code).toBe("MINOR_SIGNAL_BLOCKED");
      expect(payBlocked.payoutCents).toBe(0);
    }
    expect(missions.revokeProof(prfB.proof.proofId).ok).toBe(true);
    expect(missions.verifyInvariants()).toBe(true);
  });

  test("ComputePoolEngine blocks batch verification and payout after erasure or minor discovery", async () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const modelFlywheel = new ModelFlywheelEngine({ clock, ageAuthority });
    const erasure = createPlatformErasureBridge({ clock, modelFlywheel, ageAuthority });
    const computePool = new ComputePoolEngine({ clock, ageAuthority });

    const batA = computePool.assignBatch({
      batchId: "bat_erased",
      contributorId: "contrib_erased",
      contributorAge: 27,
      tier: "BYOKLocal",
      hasMemberPii: false,
      hasMinorData: false,
      rewardCents: 1200,
    });
    expect(batA.ok).toBe(true);
    if (!batA.ok) return;

    await erasure.erasePerson("contrib_erased");
    const digestA = computeProofOfWorkDigest({
      batchId: batA.batch.batchId,
      contributorId: batA.batch.contributorId,
      modelName: batA.batch.modelName,
      tokensProcessed: batA.batch.tokensProcessed,
      challengeNonce: batA.batch.challengeNonce,
      activationCommitment: batA.batch.activationCommitment,
    });
    const verBlocked = computePool.verifyBatch("bat_erased", { toplocHash: digestA, deterministicCheckPassed: true });
    expect(verBlocked.ok).toBe(false);
    if (!verBlocked.ok) expect(verBlocked.code).toBe("PERSON_BARRED");

    const batB = computePool.assignBatch({
      batchId: "bat_minor",
      contributorId: "contrib_minor",
      contributorAge: 29,
      tier: "BYOKLocal",
      hasMemberPii: false,
      hasMinorData: false,
      rewardCents: 1200,
    });
    expect(batB.ok).toBe(true);
    if (!batB.ok) return;

    const digestB = computeProofOfWorkDigest({
      batchId: batB.batch.batchId,
      contributorId: batB.batch.contributorId,
      modelName: batB.batch.modelName,
      tokensProcessed: batB.batch.tokensProcessed,
      challengeNonce: batB.batch.challengeNonce,
      activationCommitment: batB.batch.activationCommitment,
    });
    expect(computePool.verifyBatch("bat_minor", { toplocHash: digestB, deterministicCheckPassed: true }).ok).toBe(true);

    ageAuthority.flagMinorSignal("contrib_minor");
    const payBlocked = computePool.payBatch("bat_minor");
    expect(payBlocked.ok).toBe(false);
    if (!payBlocked.ok) expect(payBlocked.code).toBe("MINOR_SIGNAL_BLOCKED");
    expect(computePool.getTotalPaidCents()).toBe(0);
    expect(computePool.verifyInvariants()).toBe(true);
  });
});
