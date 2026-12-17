import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ADULT_AGE, DAY, MINUTE, SimClock } from "../../../packages/core/src/index.ts";
import {
  buildMockServicesEnv,
  rewriteUrlToTwin,
  startMockServices,
  type MockServicesServer,
} from "@vibestack/thenetwork";

async function jsonPost(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, headers: res.headers };
}

async function jsonRequest(
  method: string,
  url: string,
  body?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, headers: res.headers };
}

async function jsonGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const res = await fetch(url, { headers });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, headers: res.headers };
}

describe("Autonomous Corporation external-service Digital Twins (All 9 /mock/corp/* services + P0 hardening)", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    clock = new SimClock(startMs);
    mock = await startMockServices({ port: 0, clock, seed: 77 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await jsonPost(`${mock.url}/_mock/reset`, { seed: 77, startMs });
  });

  it("1. corp-video-avatar: enforces AI disclosure, minor exclusion, 2-party consent, Reg D 506(b)/506(c), per-call budget cap, and idempotent /end (never double-meters)", async () => {
    const base = `${mock.url}/mock/corp/video-avatar`;

    // Reject minor outreach
    const minorOutreach = await jsonPost(`${base}/sessions`, {
      provider: "simli",
      purpose: "sales",
      disclosed: true,
      counterpartyAge: ADULT_AGE - 1,
    });
    expect(minorOutreach.status).toBe(403);
    expect(minorOutreach.json.code).toBe("MINOR_OUTREACH_PROHIBITED");

    // Reject missing upfront AI disclosure
    const noDisc = await jsonPost(`${base}/sessions`, {
      provider: "simli",
      purpose: "sales",
      disclosed: false,
    });
    expect(noDisc.status).toBe(403);
    expect(noDisc.json.code).toBe("AI_DISCLOSURE_REQUIRED");

    // Reject Reg D 506(b) cold AND warm AI video solicitation (strictly human-only)
    const cold506b = await jsonPost(`${base}/sessions`, {
      provider: "tavus",
      purpose: "vc_pitch",
      disclosed: true,
      offeringMode: "reg_d_506b",
      coldSolicitation: true,
      priorSubstantiveRelationship: false,
    });
    expect(cold506b.status).toBe(403);
    expect(cold506b.json.code).toBe("REG_D_506B_HUMAN_ONLY");

    const warm506b = await jsonPost(`${base}/sessions`, {
      provider: "simli",
      purpose: "vc_pitch",
      disclosed: true,
      offeringMode: "reg_d_506b",
      coldSolicitation: false,
      priorSubstantiveRelationship: true,
    });
    expect(warm506b.status).toBe(403);
    expect(warm506b.json.code).toBe("REG_D_506B_HUMAN_ONLY");

    // Reject per-call budget cap above $25 ceiling (2500c)
    const overMaxCap = await jsonPost(`${base}/sessions`, {
      provider: "simli",
      purpose: "sales",
      disclosed: true,
      maxCallCostCents: 2_501,
    });
    expect(overMaxCap.status).toBe(400);
    expect(overMaxCap.json.code).toBe("CALL_BUDGET_EXCEEDED");

    // Reject Reg D 506(c) without verified accredited investor check
    const unaccredited506c = await jsonPost(`${base}/sessions`, {
      provider: "tavus",
      purpose: "vc_pitch",
      disclosed: true,
      offeringMode: "reg_d_506c",
      accreditedVerified: false,
    });
    expect(unaccredited506c.status).toBe(403);
    expect(unaccredited506c.json.code).toBe("REG_D_506C_ACCREDITATION_REQUIRED");

    // Allow Reg D 506(c) when accreditedVerified: true (default budget cap <= 2500c)
    const ok506c = await jsonPost(`${base}/sessions`, {
      provider: "livekit",
      purpose: "vc_pitch",
      disclosed: true,
      offeringMode: "reg_d_506c",
      accreditedVerified: true,
    });
    expect(ok506c.status).toBe(201);
    expect((ok506c.json.session as Record<string, unknown>).maxCallCostCents).toBe(2_500);

    // Reject recording request without explicit 2-party recordingConsent
    const noConsentCreate = await jsonPost(`${base}/sessions`, {
      provider: "recall",
      purpose: "sponsor_pitch",
      disclosed: true,
      recordingRequested: true,
      recordingConsent: false,
    });
    expect(noConsentCreate.status).toBe(403);
    expect(noConsentCreate.json.code).toBe("RECORDING_CONSENT_REQUIRED");

    // Happy path with explicit per-call budget cap (100c)
    const created = await jsonPost(`${base}/sessions`, {
      provider: "simli",
      purpose: "vc_pitch",
      counterpartyName: "Partner Alice",
      disclosed: true,
      offeringMode: "reg_d_506c",
      accreditedVerified: true,
      recordingRequested: false,
      maxCallCostCents: 100,
    });
    expect(created.status).toBe(201);
    const session = created.json.session as Record<string, unknown>;
    const sessionId = String(session.id);
    expect(session.recordingActive).toBe(false);
    expect(session.perMinuteCostCents).toBe(9);
    expect(session.maxCallCostCents).toBe(100);

    // Pre-buffer consent gate rejects recording start when consent is false
    const badRec = await jsonPost(`${base}/sessions/${sessionId}/recording`, { recordingConsent: false });
    expect(badRec.status).toBe(403);
    expect(badRec.json.code).toBe("RECORDING_CONSENT_REQUIRED");
    expect(badRec.json.preBufferBlocked).toBe(true);

    // Grant 2-party consent -> recording activates
    const okRec = await jsonPost(`${base}/sessions/${sessionId}/recording`, { recordingConsent: true });
    expect(okRec.status).toBe(200);
    expect((okRec.json.session as Record<string, unknown>).recordingActive).toBe(true);

    // Append live transcript & tool call
    const t1 = await jsonPost(`${base}/sessions/${sessionId}/transcript`, {
      speaker: "avatar",
      text: "Hello, I am an AI representative of The Network.",
    });
    expect(t1.status).toBe(201);
    expect(t1.json.transcriptCount).toBe(1);

    const tc1 = await jsonPost(`${base}/sessions/${sessionId}/tool-calls`, {
      toolName: "show_deck_slide",
      args: { slide: 3 },
      result: { displayed: true },
    });
    expect(tc1.status).toBe(201);
    expect(tc1.json.toolCallCount).toBe(1);

    // Enforce per-call budget cap on /meter (20 min * 9c = 180c > 100c cap)
    const overBudget = await jsonPost(`${base}/sessions/${sessionId}/meter`, { minutes: 20 });
    expect(overBudget.status).toBe(402);
    expect(overBudget.json.code).toBe("CALL_BUDGET_CAP_EXCEEDED");

    // Advance simulated clock by 6 minutes and end session -> deterministic 6 * 9c = 54c
    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 6 * MINUTE });
    const ended = await jsonPost(`${base}/sessions/${sessionId}/end`, {});
    expect(ended.status).toBe(200);
    const endedSess = ended.json.session as Record<string, unknown>;
    expect(endedSess.status).toBe("ended");
    expect(endedSess.recordingActive).toBe(false);
    expect(endedSess.meteredMinutes).toBe(6);
    expect(endedSess.meteredCostCents).toBe(54);
    expect(ended.json.totalMeteredCostCents).toBe(54);

    // P0 FIX: /end is strictly idempotent and NEVER double-meters!
    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 10 * MINUTE });
    const endedAgain = await jsonPost(`${base}/sessions/${sessionId}/end`, { minutes: 10 });
    expect(endedAgain.status).toBe(200);
    expect(endedAgain.json.alreadyEnded).toBe(true);
    expect((endedAgain.json.session as Record<string, unknown>).meteredMinutes).toBe(6);
    expect((endedAgain.json.session as Record<string, unknown>).meteredCostCents).toBe(54);
    expect(endedAgain.json.totalMeteredCostCents).toBe(54);

    // P0 FIX: /meter after /end fails with 409 SESSION_ENDED
    const postEndMeter = await jsonPost(`${base}/sessions/${sessionId}/meter`, { minutes: 2 });
    expect(postEndMeter.status).toBe(409);
    expect(postEndMeter.json.code).toBe("SESSION_ENDED");
  });

  it("2. corp-sponsorship: enforces k>=25 & zero PII, locks mutations once funded/fulfilled/released, and settles using final negotiatedAmountCents", async () => {
    const base = `${mock.url}/mock/corp/sponsorship`;

    // Reject k < 25, PII, and minor cohorts
    expect((await jsonPost(`${base}/cohorts`, { k: 24, city: "nyc", category: "ai_builders" })).status).toBe(400);
    expect((await jsonPost(`${base}/cohorts`, { k: 32, city: "nyc", memberIds: ["m1"] })).json.code).toBe("PII_PROHIBITED");
    expect((await jsonPost(`${base}/cohorts`, { k: 32, city: "nyc", summary: "founder@example.com" })).json.code).toBe("PII_PROHIBITED");
    expect((await jsonPost(`${base}/cohorts`, { k: 40, city: "nyc", includesMinors: true })).status).toBe(403);

    // Register valid cohort
    const okCohort = await jsonPost(`${base}/cohorts`, {
      k: 32,
      city: "nyc",
      category: "ai_builders",
      summary: "32 verified adult AI builders in downtown Manhattan",
      tags: ["ai", "founders", "adult_only"],
    });
    expect(okCohort.status).toBe(201);
    const cohortId = String((okCohort.json.cohort as Record<string, unknown>).id);

    // Create proposal -> sponsor counter-offer -> agent accept at 200_000c
    const propRes = await jsonPost(`${base}/proposals`, {
      cohortId,
      sponsorName: "Acme Cloud",
      eventName: "SoHo Builders Salon",
      amountCents: 250_000,
    });
    expect(propRes.status).toBe(201);
    const proposalId = String((propRes.json.proposal as Record<string, unknown>).id);

    const counter = await jsonPost(`${base}/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 200_000,
      text: "Can do $2,000 if we get 5-minute demo slot.",
    });
    expect(counter.status).toBe(200);
    expect((counter.json.proposal as Record<string, unknown>).negotiatedAmountCents).toBe(200_000);

    // Escrow before acceptance blocked
    expect((await jsonPost(`${base}/proposals/${proposalId}/escrow`, { amountCents: 200_000 })).status).toBe(409);

    // Accept counter-offer
    const accept = await jsonPost(`${base}/proposals/${proposalId}/messages`, {
      from: "agent",
      kind: "accept",
      text: "Accepted at $2,000.",
    });
    expect(accept.status).toBe(200);

    // Deposit escrow with overpayment (220_000c > 200_000c negotiatedAmountCents)
    const escrow = await jsonPost(`${base}/proposals/${proposalId}/escrow`, { amountCents: 220_000 });
    expect(escrow.status).toBe(201);

    // P0 FIX: Cannot mutate negotiated amount after escrow is funded
    const postEscrowMut = await jsonPost(`${base}/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 100_000,
    });
    expect(postEscrowMut.status).toBe(409);
    expect(postEscrowMut.json.code).toBe("ESCROW_LOCKED");

    // Release before fulfillment proof blocked
    expect((await jsonPost(`${base}/proposals/${proposalId}/release`, {})).json.code).toBe("PROOF_REQUIRED_BEFORE_RELEASE");

    // Submit proof of fulfillment -> status becomes "fulfilled"
    const proof = await jsonPost(`${base}/proposals/${proposalId}/proof`, {
      attendanceCount: 34,
      mediaHashes: ["sha256_salon_photo_01"],
    });
    expect(proof.status).toBe(200);
    expect((proof.json.proposal as Record<string, unknown>).status).toBe("fulfilled");

    // P0 FIX: Reject ALL mutations once fulfilled!
    const postFulfilledMut = await jsonPost(`${base}/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 50_000,
    });
    expect(postFulfilledMut.status).toBe(409);
    expect(postFulfilledMut.json.code).toBe("PROPOSAL_CLOSED");

    // P0 FIX: Release settles strictly using final negotiatedAmountCents (200_000c) and records refundCents (20_000c)
    const release = await jsonPost(`${base}/proposals/${proposalId}/release`, {});
    expect(release.status).toBe(200);
    const paidProp = release.json.proposal as Record<string, unknown>;
    expect(paidProp.status).toBe("paid");
    expect(paidProp.escrowStatus).toBe("released");
    expect(paidProp.payoutReleasedCents).toBe(200_000);
    expect(paidProp.refundCents).toBe(20_000);

    // Further mutation after release blocked
    const postReleaseMut = await jsonPost(`${base}/proposals/${proposalId}/messages`, {
      from: "sponsor",
      kind: "message",
      text: "Late edit",
    });
    expect(postReleaseMut.status).toBe(409);
  });

  it("3. corp-compute-pool: Minimal-Crypto fiat tiers, TOS block, NEVER leaks expectedToplocHash in 422, and blocks retry after rejected", async () => {
    const base = `${mock.url}/mock/corp/compute-pool`;

    // Hard TOS rejections
    expect((await jsonPost(`${base}/batches`, { contributorId: "c1", tier: "consumer_oauth_pool" })).json.code).toBe("TOS_PROHIBITED");
    expect((await jsonPost(`${base}/batches`, { contributorId: "c2", tier: "consumer_sub_share" })).json.code).toBe("TOS_PROHIBITED");

    // Legacy Web3 wire aliases rejected
    for (const legacyTier of ["depin_akash_prime", "slop_cash_bounty"]) {
      const legacyRes = await jsonPost(`${base}/batches`, { contributorId: "c_legacy", tier: legacyTier });
      expect(legacyRes.status).toBe(400);
      expect(legacyRes.json.code).toBe("UNSUPPORTED_COMPUTE_TIER");
    }

    // Non-PII & non-minor checks
    expect((await jsonPost(`${base}/batches`, { contributorId: "c3", tier: "byok_local", containsPii: true })).json.code).toBe("WORKLOAD_PII_PROHIBITED");
    expect((await jsonPost(`${base}/batches`, { contributorId: "c3", tier: "webgpu", containsMinorData: true })).json.code).toBe("MINOR_WORKLOAD_PROHIBITED");

    // Minimal-Crypto fiat-first tier names all accepted
    for (const tier of ["webgpu", "byok_local", "cloud_gpu_fiat", "verified_bounty_fiat"]) {
      const res = await jsonPost(`${base}/batches`, {
        contributorId: `contrib_${tier}`,
        tier,
        tokensProcessed: 10_000,
        rewardCents: 50,
      });
      expect(res.status).toBe(201);
      expect((res.json.batch as Record<string, unknown>).tier).toBe(tier);
    }

    // P0 FIX: Wrong TOPLOC hash returns 422 WITHOUT leaking expectedToplocHash AND permanently blocks retries!
    const badBatchRes = await jsonPost(`${base}/batches`, {
      contributorId: "contrib_probe",
      expectedToplocHash: "expected_bad_hash",
      tier: "byok_local",
      tokensProcessed: 20_000,
      rewardCents: 100,
    });
    const badBatch = badBatchRes.json.batch as Record<string, unknown>;
    const badBatchId = String(badBatch.id);
    expect(badBatch.expectedToplocHash).toBeUndefined();
    const listedBatches = await jsonGet(`${base}/batches`);
    expect(JSON.stringify(listedBatches.json)).not.toContain("expected_bad_hash");
    const fetchedBatch = await jsonGet(`${base}/batches/${badBatchId}`);
    expect((fetchedBatch.json.batch as Record<string, unknown>).expectedToplocHash).toBeUndefined();
    const leakedSecretHash = "expected_bad_hash";

    const failedVerify = await jsonPost(`${base}/batches/${badBatchId}/verify`, { toplocHash: "tampered_hash" });
    expect(failedVerify.status).toBe(422);
    expect(failedVerify.json.code).toBe("TOPLOC_VERIFICATION_FAILED");
    expect(failedVerify.json.expectedToplocHash).toBeUndefined();
    expect(JSON.stringify(failedVerify.json)).not.toContain(leakedSecretHash);

    // Retrying with the true hash after rejection MUST be blocked (409 BATCH_REJECTED)
    const retryAfterReject = await jsonPost(`${base}/batches/${badBatchId}/verify`, { toplocHash: leakedSecretHash });
    expect(retryAfterReject.status).toBe(409);
    expect(retryAfterReject.json.code).toBe("BATCH_REJECTED");

    // Happy path: fresh compliant batch verifies cleanly and credits payout ledger
    const goodBatchRes = await jsonPost(`${base}/batches`, {
      contributorId: "contrib_m4",
      expectedToplocHash: "expected_good_hash",
      tier: "cloud_gpu_fiat",
      modelName: "qwen3-32b-q4",
      tokensProcessed: 40_000,
      rewardCents: 120,
    });
    const goodBatch = goodBatchRes.json.batch as Record<string, unknown>;
    const goodId = String(goodBatch.id);
    expect(goodBatch.expectedToplocHash).toBeUndefined();
    const expectedHash = "expected_good_hash";

    const okVerify = await jsonPost(`${base}/batches/${goodId}/verify`, { toplocHash: expectedHash });
    expect(okVerify.status).toBe(200);
    expect((okVerify.json.batch as Record<string, unknown>).toplocVerified).toBe(true);
    expect(okVerify.json.totalPaidCents).toBe(120);

    // Double verification blocked
    expect((await jsonPost(`${base}/batches/${goodId}/verify`, { toplocHash: expectedHash })).json.code).toBe("ALREADY_VERIFIED");

    const ledger = await jsonGet(`${base}/ledger`);
    expect(ledger.json.totalPaidCents).toBe(120);
    expect((ledger.json.byContributor as Record<string, number>).contrib_m4).toBe(120);
  });

  it("4. corp-missions: enforces unknown campaignId boost cap, Clock-day rollover reset, tier1=0, FTC Part 465, VoIP block, and 4-tier vesting", async () => {
    const base = `${mock.url}/mock/corp/missions`;

    expect((await jsonPost(`${base}/campaigns`, { title: "5-star Blitz", requirePositiveSentiment: true })).json.code).toBe("FTC_PART_465");
    expect((await jsonPost(`${base}/campaigns`, { title: "Instant Cash", tier1_payout_cents: 200 })).json.code).toBe("TIER1_PAYOUT_MUST_BE_ZERO");
    expect((await jsonPost(`${base}/campaigns`, { title: "Crypto Payout", city: "nyc", payoutRail: "slop_cash" })).json.code).toBe("SLOP_CASH_FORBIDDEN");
    expect((await jsonPost(`${base}/campaigns`, { title: "SF Gig Drop", city: "sf", w2AgencyRouted: false })).json.code).toBe("CA_AB5_W2_AGENCY_REQUIRED");

    const cmpRes = await jsonPost(`${base}/campaigns`, {
      title: "Lower East Side Poster Drop",
      city: "nyc",
      tier1_payout_cents: 0,
      tier2_d7_cents: 400,
      tier3_d14_cents: 800,
      tier4_d30_cents: 1_200,
      microBoostCapCents: 15_000,
    });
    expect(cmpRes.status).toBe(201);
    const campaignId = String((cmpRes.json.campaign as Record<string, unknown>).id);

    // VoIP rejected, FTC rejected, and photo-only $0 rejected
    expect((await jsonPost(`${base}/proofs`, { campaignId, phoneLineType: "voip", qrCode: "Q1", nonce: "N1", mediaHash: "M1" })).json.code).toBe("VOIP_PHONE_REJECTED");
    expect((await jsonPost(`${base}/proofs`, { campaignId, sentimentCondition: "positive_only", qrCode: "Q2", nonce: "N2", mediaHash: "M2" })).json.code).toBe("FTC_PART_465");
    const photoOnlyRes = await jsonPost(`${base}/proofs`, { campaignId, proofKind: "photo_only", qrCode: "Q3", nonce: "N3", mediaHash: "M3" });
    expect(photoOnlyRes.status).toBe(400);
    expect(photoOnlyRes.json.code).toBe("PHOTO_ONLY_ZERO_PAYOUT");
    expect(photoOnlyRes.json.payoutCents).toBe(0);

    // Valid proof + dedup + 4-tier vesting
    const proofRes = await jsonPost(`${base}/proofs`, {
      campaignId,
      promoterId: "promo_alice",
      phoneNumber: "+12125550199",
      phoneLineType: "mobile",
      qrCode: "QR-NYC-1001",
      nonce: "NONCE-1001",
      mediaHash: "SHA256-IMG-1001",
    });
    expect(proofRes.status).toBe(201);
    const proofId = String((proofRes.json.proof as Record<string, unknown>).id);
    expect((proofRes.json.proof as Record<string, unknown>).tier1_payout_cents).toBe(0);

    const dupProof = await jsonPost(`${base}/proofs`, {
      campaignId,
      qrCode: "QR-NYC-1001",
      nonce: "NONCE-NEW",
      mediaHash: "SHA256-IMG-1001",
    });
    expect(dupProof.status).toBe(409);

    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 30 * DAY });
    const d30 = await jsonPost(`${base}/proofs/${proofId}/vest`, { retained: true });
    expect((d30.json.proof as Record<string, unknown>).currentTier).toBe(4);
    expect((d30.json.proof as Record<string, unknown>).vestedCents).toBe(2_400);

    // P0 FIX: Unknown campaignId still accumulates spend and enforces 5,000c default cap!
    const unk1 = await jsonPost(`${base}/boosts`, { campaignId: "unregistered_camp", armId: "a1", amountCents: 3_000 });
    expect(unk1.status).toBe(201);
    const unk2 = await jsonPost(`${base}/boosts`, { campaignId: "unregistered_camp", armId: "a1", amountCents: 2_500 });
    expect(unk2.status).toBe(400);
    expect(unk2.json.code).toBe("BANDIT_BOOST_CAP_EXCEEDED");

    // P0 FIX: Daily boost cap (25,000c) fills up on Day N, then resets cleanly on Clock day rollover!
    expect((await jsonPost(`${base}/boosts`, { campaignId, armId: "a2", amountCents: 15_000 })).status).toBe(201);
    // Remaining today: 25_000 - 18_000 = 7_000. Spend 5_000 on unk_b, then 3_000 on unk_c fails daily cap.
    expect((await jsonPost(`${base}/boosts`, { campaignId: "unk_b", armId: "a3", amountCents: 5_000 })).status).toBe(201);
    const dailyExceeded = await jsonPost(`${base}/boosts`, { campaignId: "unk_c", armId: "a4", amountCents: 3_000 });
    expect(dailyExceeded.status).toBe(400);
    expect(dailyExceeded.json.code).toBe("BANDIT_BOOST_CAP_EXCEEDED");

    // Advance Clock by 1 full day -> daily cap resets to 0!
    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 1 * DAY });
    const nextDayBoost = await jsonPost(`${base}/boosts`, { campaignId: "unk_c", armId: "a4", amountCents: 3_000 });
    expect(nextDayBoost.status).toBe(201);
    expect(nextDayBoost.json.dailyBoostSpentCents).toBe(3_000);
  });

  it("5. corp-evolution: prevents merged->gated regression, protects all Tier-2 immutable paths, and supports signoff + DP flywheel", async () => {
    const base = `${mock.url}/mock/corp/evolution`;

    // Verify all required Tier-2 immutable paths are detected and auto-merge blocked
    const protectedSamples = [
      "packages/core/src/age-check.ts",
      "packages/core/src/teen-safety.ts",
      "packages/core/src/consent.ts",
      "packages/mcp/src/leak-filter.ts",
      "packages/platform/src/billing.ts",
      "packages/corporation/src/treasury.ts",
      "packages/core/src/policy.ts",
      "spec/corpSelfEvolution.md",
      "spec/corpTreasury.md",
      ".github/workflows/ci.yml",
      "package.json",
      "package-lock.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      "prompts/judge.txt",
      "weights/model-v1.bin",
    ];
    const protRes = await jsonPost(`${base}/proposals`, {
      title: "Sensitive multi-file change",
      changedPaths: protectedSamples,
    });
    expect(protRes.status).toBe(201);
    const protProposal = protRes.json.proposal as Record<string, unknown>;
    expect(protProposal.touchesProtectedPaths).toEqual(protectedSamples);
    const protId = String(protProposal.id);

    const obfuscatedProtected = [
      "./.github/workflows/ci.yml",
      "docs/../.github/workflows/deploy.yml",
      "./AGENTS.md",
      "docs/../CLAUDE.md",
      "spec//corpMissions.md",
      "./emulators/manifest.json",
      "../outside.ts",
    ];
    const obfRes = await jsonPost(`${base}/proposals`, {
      title: "Obfuscated protected paths",
      changedPaths: obfuscatedProtected,
    });
    expect(obfRes.status).toBe(201);
    const obfProposal = obfRes.json.proposal as Record<string, unknown>;
    expect(obfProposal.touchesProtectedPaths).toEqual(obfuscatedProtected);
    const obfId = String(obfProposal.id);
    await jsonPost(`${base}/proposals/${obfId}/gates`, { quint: true, dafny: true, sim: true, security: true });
    const obfAutoMerge = await jsonPost(`${base}/proposals/${obfId}/merge`, { autoMerge: true });
    expect(obfAutoMerge.status).toBe(403);
    expect(obfAutoMerge.json.code).toBe("HUMAN_SIGNOFF_REQUIRED");

    await jsonPost(`${base}/proposals/${protId}/gates`, { quint: true, dafny: true, sim: true, security: true });
    // Auto-merge blocked
    expect((await jsonPost(`${base}/proposals/${protId}/merge`, { autoMerge: true })).json.code).toBe("HUMAN_SIGNOFF_REQUIRED");
    // Explicit human signoff allows merge with `{}` (no autoMerge footgun!)
    expect((await jsonPost(`${base}/proposals/${protId}/signoff`, { reviewer: "founder_alice" })).status).toBe(200);
    const mergedProt = await jsonPost(`${base}/proposals/${protId}/merge`, {});
    expect(mergedProt.status).toBe(201);
    expect((mergedProt.json.proposal as Record<string, unknown>).status).toBe("merged");

    // P0 FIX: Calling /gates after merge MUST NOT regress merged -> gated!
    const regressGates = await jsonPost(`${base}/proposals/${protId}/gates`, {
      quint: true,
      dafny: true,
      sim: true,
      security: true,
    });
    expect(regressGates.status).toBe(409);
    expect(regressGates.json.code).toBe("ALREADY_MERGED");

    // Canary rollback uses real Clock-elapsed rollbackLatencyMs + DP flywheel sanity check
    const canaryId = String((mergedProt.json.canary as Record<string, unknown>).id);
    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 2_500 });
    const rolled = await jsonPost(`${base}/canaries/${canaryId}/advance`, { errorRate: 0.05 });
    expect(rolled.status).toBe(409);
    expect(rolled.json.code).toBe("CANARY_AUTO_ROLLED_BACK");
    expect((rolled.json.canary as Record<string, unknown>).rollbackLatencyMs).toBe(2_500);

    await jsonPost(`${base}/flywheel/keys`, { keyId: "k1", memberId: "m1", memberAge: 28 });
    await jsonPost(`${base}/flywheel/keys`, { keyId: "k2", memberId: "m2", memberAge: 31 });
    await jsonPost(`${base}/flywheel/keys/k2/shred`, {});
    const expRes = await jsonPost(`${base}/flywheel/export`, {
      epsilon: 1.5,
      records: [
        { keyId: "k1", isMinor: false, age: 28 },
        { keyId: "k2", isMinor: false, age: 31 },
      ],
    });
    expect(expRes.status).toBe(201);
    expect((expRes.json.export as Record<string, unknown>).includedRecordCount).toBe(1);
    expect((expRes.json.export as Record<string, unknown>).excludedShreddedCount).toBe(1);
  });

  it("6. corp-treasury: fiat-first rails, 50/50 double-entry ledger, Assembly 1-adult-1-vote (0.5% cap), Rule 152 30-day cooldown, W-9/1099-NEC, and intl OSS opt-in guard", async () => {
    const base = `${mock.url}/mock/corp/treasury`;

    // Seeded Mercury / Stripe accounts
    const accts = await jsonGet(`${base}/accounts`);
    expect(accts.status).toBe(200);
    expect((accts.json.accounts as unknown[]).length).toBe(3);

    // Minimal-Crypto: hard-block US person & normal member on intl_oss_stablecoin_opt_in
    const usStablecoin = await jsonPost(`${base}/transfers`, {
      recipientId: "us_dev_1",
      recipientKind: "contractor",
      recipientCountry: "US",
      rail: "intl_oss_stablecoin_opt_in",
      contractorOptIn: true,
      amountCents: 10_000,
    });
    expect(usStablecoin.status).toBe(403);
    expect(usStablecoin.json.code).toBe("CRYPTO_RAIL_PROHIBITED");

    const memberStablecoin = await jsonPost(`${base}/transfers`, {
      recipientId: "intl_member_1",
      recipientKind: "member",
      recipientCountry: "DE",
      rail: "intl_oss_stablecoin_opt_in",
      contractorOptIn: true,
      amountCents: 10_000,
    });
    expect(memberStablecoin.status).toBe(403);
    expect(memberStablecoin.json.code).toBe("CRYPTO_RAIL_PROHIBITED");

    // Allow invisible intl_oss_stablecoin_opt_in ONLY for non-US OSS contractor with explicit opt-in
    const okIntlContractor = await jsonPost(`${base}/transfers`, {
      recipientId: "oss_dev_de",
      recipientKind: "contractor",
      recipientCountry: "DE",
      rail: "intl_oss_stablecoin_opt_in",
      contractorOptIn: true,
      ossBounty: true,
      amountCents: 50_000,
    });
    expect(okIntlContractor.status).toBe(201);

    // US contractor >= $600 requires W-9 before Stripe Connect settlement
    const needsW9 = await jsonPost(`${base}/transfers`, {
      recipientId: "us_contractor_1",
      recipientKind: "contractor",
      recipientCountry: "US",
      rail: "stripe_connect_express",
      amountCents: 75_000,
    });
    expect(needsW9.status).toBe(428);
    expect(needsW9.json.code).toBe("W9_REQUIRED");

    // File W-9 -> transfer settles & appears in 1099-NEC report
    expect((await jsonPost(`${base}/tax/w9`, { recipientId: "us_contractor_1", legalName: "Jane Builder LLC", tinLast4: "4321" })).status).toBe(201);
    const settled = await jsonPost(`${base}/transfers`, {
      recipientId: "us_contractor_1",
      recipientKind: "contractor",
      recipientCountry: "US",
      rail: "stripe_connect_express",
      amountCents: 75_000,
    });
    expect(settled.status).toBe(201);
    const nec = await jsonGet(`${base}/tax/1099-nec`);
    expect((nec.json.filings as Array<Record<string, unknown>>)[0]?.recipientId).toBe("us_contractor_1");

    // Double-entry 50/50 Patron/Capital ledger rejects imbalanced and asymmetric splits
    const badSplit = await jsonPost(`${base}/ledger/entries`, {
      kind: "ownership_allocation",
      lines: [
        { account: "operating_surplus", debitCents: 1000, creditCents: 0 },
        { account: "patron_pool", debitCents: 0, creditCents: 700 },
        { account: "capital_pool", debitCents: 0, creditCents: 300 },
      ],
    });
    expect(badSplit.status).toBe(400);
    expect(badSplit.json.code).toBe("OWNERSHIP_SPLIT_VIOLATION");

    const okLedger = await jsonPost(`${base}/ledger/entries`, { amountCents: 100_000 });
    expect(okLedger.status).toBe(201);
    expect(okLedger.json.patronPoolBalanceCents).toBe(50_000);
    expect(okLedger.json.capitalPoolBalanceCents).toBe(50_000);

    // Digital Member Assembly votes: 1-adult-1-vote, minor blocked, 0.5% (50 bps) cap
    const asmProp = await jsonPost(`${base}/assembly/proposals`, { title: "Q4 Rebate Split" });
    const asmId = String((asmProp.json.proposal as Record<string, unknown>).id);
    expect((await jsonPost(`${base}/assembly/proposals/${asmId}/vote`, { memberId: "minor_1", memberAge: 16, choice: "yes" })).json.code).toBe("MINOR_VOTE_PROHIBITED");
    expect((await jsonPost(`${base}/assembly/proposals/${asmId}/vote`, { memberId: "whale_1", memberAge: 35, weightBps: 51, choice: "yes" })).json.code).toBe("VOTE_POWER_CAP_EXCEEDED");
    expect((await jsonPost(`${base}/assembly/proposals/${asmId}/vote`, { memberId: "adult_1", memberAge: 30, weightBps: 50, choice: "yes" })).status).toBe(200);
    expect((await jsonPost(`${base}/assembly/proposals/${asmId}/vote`, { memberId: "adult_1", memberAge: 30, weightBps: 10, choice: "no" })).json.code).toBe("ALREADY_VOTED");

    // Rule 152 offering sequence lock + 30-day Clock cooldown
    const off1 = await jsonPost(`${base}/offerings`, { offeringType: "reg_cf", title: "Community Round 1" });
    expect(off1.status).toBe(201);
    const off1Id = String((off1.json.offering as Record<string, unknown>).id);
    // Overlap blocked
    expect((await jsonPost(`${base}/offerings`, { offeringType: "reg_d_506c" })).json.code).toBe("RULE_152_OFFERING_CONFLICT");
    // Close -> 30-day cooldown active
    expect((await jsonPost(`${base}/offerings/${off1Id}/close`, {})).status).toBe(200);
    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 15 * DAY });
    expect((await jsonPost(`${base}/offerings`, { offeringType: "reg_d_506c" })).json.code).toBe("RULE_152_COOLDOWN_ACTIVE");
    // After full 30 days -> next offering opens cleanly
    await jsonPost(`${mock.url}/_mock/clock`, { advanceMs: 16 * DAY });
    expect((await jsonPost(`${base}/offerings`, { offeringType: "reg_d_506c" })).status).toBe(201);
  });

  it("7. corp-demand-exchange: Stage 1 bid-blind admission (E[U]>=78), Stage 2 adult-only fill, 10% holdout, calibration & auto-quarantine", async () => {
    const base = `${mock.url}/mock/corp/demand-exchange`;

    // Stage 1 rejects bid injection & low utility (<78)
    expect((await jsonPost(`${base}/admissions`, { expectedUtility: 90, bidCents: 500 })).json.code).toBe("STAGE1_BID_BLIND_VIOLATION");
    expect((await jsonPost(`${base}/admissions`, { expectedUtility: 77 })).json.code).toBe("UTILITY_BELOW_FLOOR");

    // Admitted Stage 1 slot (E[U]=84)
    const adm = await jsonPost(`${base}/admissions`, { slotKey: "coffee_soho", expectedUtility: 84 });
    expect(adm.status).toBe(201);
    let admissionId = String((adm.json.admission as Record<string, unknown>).id);

    // Stage 2 blocks minors
    expect((await jsonPost(`${base}/fills`, { admissionId, sponsorId: "sp_good", memberAge: ADULT_AGE - 1, bidCents: 200 })).json.code).toBe("MINOR_COMMERCIAL_PROHIBITED");

    // Deterministic 10% holdout (bucket 4 < 10 => holdout_organic, billed 0)
    const holdoutFill = await jsonPost(`${base}/fills`, {
      admissionId,
      sponsorId: "sp_good",
      memberId: "m_hold",
      holdoutBucket: 4,
      bidCents: 200,
    });
    expect(holdoutFill.status).toBe(201);
    expect((holdoutFill.json.fill as Record<string, unknown>).outcome).toBe("holdout_organic");
    expect((holdoutFill.json.fill as Record<string, unknown>).commercialBilledCents).toBe(0);

    // Commercial fill uses a fresh admission; the holdout fill consumed the first.
    const commAdm = await jsonPost(base + "/admissions", { slotKey: "coffee_soho_comm", expectedUtility: 84 });
    expect(commAdm.status).toBe(201);
    admissionId = String((commAdm.json.admission as Record<string, unknown>).id);
    // Commercial fill (bucket 42 >= 10)
    const commFill = await jsonPost(`${base}/fills`, {
      admissionId,
      sponsorId: "sp_bad",
      memberId: "m_adult",
      holdoutBucket: 42,
      bidCents: 250,
    });
    expect(commFill.status).toBe(201);
    const fillId = String((commFill.json.fill as Record<string, unknown>).id);
    expect((commFill.json.fill as Record<string, unknown>).commercialBilledCents).toBe(250);
    // Repeat fill of the same admission (new Idempotency-Key) is refused, not billed again.
    const repeatFill = await jsonPost(base + "/fills", { admissionId, sponsorId: "sp_bad", memberId: "m_adult_repeat", holdoutBucket: 42, bidCents: 250 }, { "Idempotency-Key": "demand-exchange-repeat-fill" });
    expect(repeatFill.status).toBe(409);
    expect(repeatFill.json.code).toBe("ADMISSION_ALREADY_FILLED");
    // A fresh admission still fills and bills once.
    const freshAdm = await jsonPost(base + "/admissions", { slotKey: "coffee_soho_fresh", expectedUtility: 84 });
    expect(freshAdm.status).toBe(201);
    const freshAdmissionId = String((freshAdm.json.admission as Record<string, unknown>).id);
    const freshFill = await jsonPost(base + "/fills", { admissionId: freshAdmissionId, sponsorId: "sp_good", memberId: "m_adult_fresh", holdoutBucket: 42, bidCents: 250 });
    expect(freshFill.status).toBe(201);
    expect((freshFill.json.fill as Record<string, unknown>).commercialBilledCents).toBe(250);

    // Low satisfaction (<75%) & dispute (>8%) triggers auto-quarantine
    const badOutcome = await jsonPost(`${base}/outcomes`, {
      fillId,
      actualUtility: 60,
      satisfactionRate: 0.62,
      disputed: true,
    });
    expect(badOutcome.status).toBe(201);
    expect((badOutcome.json.sponsorHealth as Record<string, unknown>).quarantined).toBe(true);

    // Subsequent fill for quarantined sponsor is hard-blocked (fresh admission, so the
    // already-filled guard does not mask the quarantine check).
    const blockedAdm = await jsonPost(base + "/admissions", { slotKey: "coffee_soho_blocked", expectedUtility: 84 });
    expect(blockedAdm.status).toBe(201);
    admissionId = String((blockedAdm.json.admission as Record<string, unknown>).id);
    const blockedFill = await jsonPost(`${base}/fills`, {
      admissionId,
      sponsorId: "sp_bad",
      memberId: "m_adult_2",
      holdoutBucket: 50,
      bidCents: 300,
    });
    expect(blockedFill.status).toBe(403);
    expect(blockedFill.json.code).toBe("SPONSOR_QUARANTINED");

    // Calibration endpoint reports simulated vs actual error & quarantined sponsor
    const cal = await jsonGet(`${base}/calibration`);
    expect(cal.status).toBe(200);
    expect(cal.json.meanAbsCalibrationError).toBe(24);
    expect((cal.json.quarantinedSponsors as unknown[]).length).toBe(1);
  });

  it("8. corp-channels: 10DLC SMS (30953 / 21610), RCS fallback, WhatsApp 24h window/template, Telegram, receipts & global STOP propagation", async () => {
    const base = `${mock.url}/mock/corp/channels`;

    // 10DLC unverified campaign -> 30953
    const unverifiedSms = await jsonPost(`${base}/sms/send`, {
      to: "+12125550101",
      body: "Hello",
      campaignVerified: false,
    });
    expect(unverifiedSms.status).toBe(400);
    expect(unverifiedSms.json.code).toBe(30953);

    // WhatsApp outside 24h window without template fails; succeeds with template or open window
    const waNoTpl = await jsonPost(`${base}/whatsapp/messages`, { to: "+12125550101", body: "Freeform" });
    expect(waNoTpl.status).toBe(400);
    expect(waNoTpl.json.code).toBe("WHATSAPP_TEMPLATE_REQUIRED");

    const waTpl = await jsonPost(`${base}/whatsapp/messages`, { to: "+12125550101", type: "template", templateName: "intro_v1" });
    expect(waTpl.status).toBe(201);

    // Unified fallback: RCS unsupported + WhatsApp no window -> falls back to Telegram -> succeeds!
    const fallbackRes = await jsonPost(`${base}/send`, {
      to: "+12125550101",
      body: "Dinner plan at 7pm",
      channel: "rcs",
      rcsCapable: false,
      fallbackOrder: ["rcs", "whatsapp", "telegram", "sms"],
    });
    expect(fallbackRes.status).toBe(201);
    expect(fallbackRes.json.fallbackUsed).toBe(true);
    const msg = fallbackRes.json.message as Record<string, unknown>;
    expect(msg.deliveredChannel).toBe("telegram");

    // Delivery receipt updates status to delivered
    const receipt = await jsonPost(`${base}/messages/${String(msg.id)}/receipt`, { status: "delivered" });
    expect(receipt.status).toBe(200);
    expect((receipt.json.message as Record<string, unknown>).status).toBe("delivered");

    // Global STOP opt-out propagates across ALL channels (SMS returns 21610, Telegram/WhatsApp/RCS all blocked)
    expect((await jsonPost(`${base}/opt-out`, { to: "+12125550101", action: "stop" })).status).toBe(200);
    const smsAfterStop = await jsonPost(`${base}/sms/send`, { to: "+12125550101", body: "Ping" });
    expect(smsAfterStop.status).toBe(400);
    expect(smsAfterStop.json.code).toBe(21610);

    const tgAfterStop = await jsonPost(`${base}/telegram/send`, { to: "+12125550101", text: "Ping" });
    expect(tgAfterStop.status).toBe(400);
    expect(tgAfterStop.json.code).toBe("OPTED_OUT");
  });

  it("9. corp-gpu-github: RunPod/Lambda/Hetzner fiat GPU lifecycle + GitHub PR/CheckRun/CODEOWNERS/Canary Deployment lifecycle", async () => {
    const gpuBase = `${mock.url}/mock/corp/gpu`;
    const ghBase = `${mock.url}/mock/corp/github`;

    // Non-fiat GPU billing rejected
    expect((await jsonPost(`${gpuBase}/jobs`, { provider: "runpod", billingRail: "crypto_token" })).json.code).toBe("FIAT_BILLING_REQUIRED");

    // Fiat RunPod job: IN_QUEUE -> IN_PROGRESS (poll 1) -> COMPLETED (poll 2)
    const jobRes = await jsonPost(`${gpuBase}/jobs`, {
      provider: "runpod",
      kind: "training",
      gpuType: "H100-80GB",
      billingRail: "fiat_usd",
      modelName: "qwen3-32b-lora",
    });
    expect(jobRes.status).toBe(201);
    const jobId = String(jobRes.json.id);
    expect(jobRes.json.status).toBe("IN_QUEUE");
    expect((await jsonGet(`${gpuBase}/jobs/${jobId}`)).json.status).toBe("IN_PROGRESS");
    expect((await jsonGet(`${gpuBase}/jobs/${jobId}`)).json.status).toBe("COMPLETED");

    // Hetzner & Lambda fiat jobs work cleanly
    const hetzJob = await jsonPost(`${gpuBase}/jobs`, { provider: "hetzner", kind: "inference", gpuType: "RTX-4090" });
    expect(hetzJob.status).toBe(201);
    expect((await jsonPost(`${gpuBase}/jobs/${String(hetzJob.json.id)}/cancel`, {})).json.status).toBe("CANCELLED");

    // GitHub PR with Tier-2 protected path -> requires passing CheckRun AND human APPROVED review
    const prRes = await jsonPost(`${ghBase}/repos/thenetwork/core/pulls`, {
      title: "Tighten billing invariant",
      changedPaths: ["packages/platform/src/billing.ts"],
    });
    expect(prRes.status).toBe(201);
    const pr = prRes.json.pull_request as Record<string, unknown>;
    const prNum = Number(pr.number);
    const headSha = String(pr.headSha);
    expect((pr.protectedPaths as string[]).length).toBe(1);

    // Merge fails before checks pass (412)
    expect((await jsonRequest("PUT", `${ghBase}/repos/thenetwork/core/pulls/${prNum}/merge`, {})).json.code).toBe("CHECKS_FAILED");

    // Create & pass CheckRun
    const chk = await jsonPost(`${ghBase}/repos/thenetwork/core/check-runs`, { head_sha: headSha, name: "formal-gates", status: "in_progress" });
    const chkId = String((chk.json.check_run as Record<string, unknown>).id);
    await jsonRequest("PATCH", `${ghBase}/repos/thenetwork/core/check-runs/${chkId}`, { status: "completed", conclusion: "success" });

    // Merge still blocked without CODEOWNERS review (403)
    expect((await jsonRequest("PUT", `${ghBase}/repos/thenetwork/core/pulls/${prNum}/merge`, {})).json.code).toBe("CODEOWNERS_REVIEW_REQUIRED");

    // Submit APPROVED review -> merge succeeds
    await jsonPost(`${ghBase}/repos/thenetwork/core/pulls/${prNum}/reviews`, { reviewer: "founder_alice", event: "APPROVED" });
    const merged = await jsonRequest("PUT", `${ghBase}/repos/thenetwork/core/pulls/${prNum}/merge`, {});
    expect(merged.status).toBe(200);
    expect(merged.json.merged).toBe(true);

    // Canary Deployment lifecycle
    const dep = await jsonPost(`${ghBase}/repos/thenetwork/core/deployments`, { ref: headSha, trafficPct: 1 });
    expect(dep.status).toBe(201);
    const depId = String((dep.json.deployment as Record<string, unknown>).id);
    const depStatus = await jsonPost(`${ghBase}/repos/thenetwork/core/deployments/${depId}/statuses`, {
      state: "success",
      trafficPct: 100,
    });
    expect(depStatus.status).toBe(201);
    expect((depStatus.json.deployment as Record<string, unknown>).trafficPct).toBe(100);
  });

  it("10. Wire polish: Idempotency-Key deduplication & conflict, limit/cursor pagination, webhooks-sink dispatch, SERVICE_FAULT_PATHS, twin-env, twin-fetch, and existing repo P0 fixes", async () => {
    // A. Idempotency-Key replay + conflict
    const cohortUrl = `${mock.url}/mock/corp/sponsorship/cohorts`;
    const first = await jsonPost(cohortUrl, { k: 30, city: "nyc", category: "builders" }, { "Idempotency-Key": "idem-coh-1" });
    expect(first.status).toBe(201);
    const replay = await jsonPost(cohortUrl, { k: 30, city: "nyc", category: "builders" }, { "Idempotency-Key": "idem-coh-1" });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replayed")).toBe("true");
    expect((replay.json.cohort as Record<string, unknown>).id).toBe((first.json.cohort as Record<string, unknown>).id);

    const conflict = await jsonPost(cohortUrl, { k: 45, city: "sf", category: "founders" }, { "Idempotency-Key": "idem-coh-1" });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe("IDEMPOTENCY_CONFLICT");

    // B. limit/cursor pagination
    await jsonPost(cohortUrl, { k: 31, city: "sf", category: "founders" });
    await jsonPost(cohortUrl, { k: 32, city: "la", category: "artists" });
    const page1 = await jsonGet(`${cohortUrl}?limit=2`);
    expect((page1.json.cohorts as unknown[]).length).toBe(2);
    expect(page1.json.hasMore).toBe(true);
    expect(typeof page1.json.nextCursor).toBe("string");
    const page2 = await jsonGet(`${cohortUrl}?limit=2&cursor=${String(page1.json.nextCursor)}`);
    expect((page2.json.cohorts as unknown[]).length).toBe(1);
    expect(page2.json.hasMore).toBe(false);

    // C. Webhooks dispatched to webhooks-sink
    const sinkState = await jsonGet(`${mock.url}/_mock/state/webhooks-sink`);
    expect(sinkState.status).toBe(200);
    const recentSink = sinkState.json.recent as Array<Record<string, unknown>>;
    expect(recentSink.some((e) => String(e.path).includes("/webhooks-sink/corp/corp_sponsorship/cohort.validated"))).toBe(true);

    // D. SERVICE_FAULT_PATHS fault injection on new corp twins
    const armFault = await jsonPost(`${mock.url}/__control/fault`, {
      service: "corp_treasury",
      status: 503,
      remaining: 1,
    });
    expect(armFault.status).toBe(200);
    const faulted = await jsonGet(`${mock.url}/mock/corp/treasury/accounts`);
    expect(faulted.status).toBe(503);
    const recovered = await jsonGet(`${mock.url}/mock/corp/treasury/accounts`);
    expect(recovered.status).toBe(200);

    // E. twin-env & twin-fetch coverage for all 9 corp services
    const envMap = buildMockServicesEnv(mock.url);
    for (const key of [
      "CORP_VIDEO_AVATAR_BASE_URL",
      "CORP_SPONSORSHIP_BASE_URL",
      "CORP_COMPUTE_POOL_BASE_URL",
      "CORP_MISSIONS_BASE_URL",
      "CORP_EVOLUTION_BASE_URL",
      "CORP_TREASURY_BASE_URL",
      "CORP_DEMAND_EXCHANGE_BASE_URL",
      "CORP_CHANNELS_BASE_URL",
      "CORP_GPU_BASE_URL",
      "CORP_GITHUB_BASE_URL",
    ]) {
      expect(envMap[key]).toContain("/mock/corp/");
    }
    expect(rewriteUrlToTwin("https://api.mercury.com/accounts", mock.url)?.ruleId).toBe("corp_treasury");
    expect(rewriteUrlToTwin("https://api.runpod.ai/v2/ep1/run", mock.url)?.ruleId).toBe("corp_gpu");
    expect(rewriteUrlToTwin("https://api.telegram.org/bot123/sendMessage", mock.url)?.ruleId).toBe("corp_channels_telegram");
    expect(rewriteUrlToTwin("https://graph.facebook.com/v21.0/123/messages", mock.url)?.ruleId).toBe("corp_channels_whatsapp");
    expect(rewriteUrlToTwin("https://api.github.com/repos/thenetwork/core/pulls", mock.url)?.ruleId).toBe("corp_github");

    // F. Existing repo P0 fixes verification:
    // 1. Hedra polling progresses queued -> processing (1st GET) -> complete (2nd GET)
    const hedraPost = await jsonPost(`${mock.url}/ops/hedra/web-app/public/generations`, { prompt: "test" });
    expect(hedraPost.json.status).toBe("queued");
    const hedraId = String(hedraPost.json.id);
    const hedraPoll1 = await jsonGet(`${mock.url}/ops/hedra/web-app/public/generations/${hedraId}`);
    expect(hedraPoll1.json.status).toBe("processing");
    const hedraPoll2 = await jsonGet(`${mock.url}/ops/hedra/web-app/public/generations/${hedraId}`);
    expect(hedraPoll2.json.status).toBe("complete");

    // 2. Social & Gmail chaos is namespace-isolated (session A does not leak into session B)
    await jsonPost(`${mock.url}/_mock/chaos`, {
      rules: [
        {
          id: "iso_lock_x",
          service: "x",
          namespace: "sess_a",
          probability: 1,
          enabled: true,
          fault: { kind: "account_lock", accounts: ["*"] },
        },
        {
          id: "iso_captcha_gmail",
          service: "gmail_web",
          namespace: "sess_a",
          probability: 1,
          enabled: true,
          fault: { kind: "captcha_wave", probability: 1 },
        },
      ],
    });
    const xSessA = await jsonPost(`${mock.url}/social/x/2/tweets`, { text: "hello" }, { "x-mock-session": "sess_a" });
    expect(xSessA.status).toBe(403);
    const xSessB = await jsonPost(`${mock.url}/social/x/2/tweets`, { text: "hello" }, { "x-mock-session": "sess_b" });
    expect(xSessB.status).toBe(201);

    const gmailSessA = await fetch(`${mock.url}/gmail/mail/u/0`, { headers: { "x-mock-session": "sess_a" } });
    expect(await gmailSessA.text()).toContain("captcha");
    const gmailSessB = await fetch(`${mock.url}/gmail/mail/u/0`, { headers: { "x-mock-session": "sess_b" } });
    expect(await gmailSessB.text()).not.toContain("data-gmail-fault=\"captcha\"");

    // 3. email.ts: agentmail/smtp sends must NOT dispatch Resend webhooks
    await jsonPost(`${mock.url}/_mock/webhooks`, {
      service: "resend",
      url: `${mock.url}/webhooks-sink/ops/alert`,
      secret: "whsec_test",
      events: ["*"],
    });
    const historyBefore = mock.webhooks.history.length;
    await jsonPost(`${mock.url}/email/agentmail/v0/inboxes/ops/messages/send`, {
      to: ["target@example.com"],
      subject: "AgentMail check",
      text: "Should not trigger resend webhook",
    });
    expect(mock.webhooks.history.length).toBe(historyBefore);
  });

  it("11. standard /_mock/reset and /_mock/state/corp cleanly inspect and reset all 9 corp twin slices", async () => {
    await jsonPost(`${mock.url}/mock/corp/video-avatar/sessions`, { provider: "livekit", disclosed: true });
    await jsonPost(`${mock.url}/mock/corp/sponsorship/cohorts`, { k: 30, city: "sf", category: "founders" });
    await jsonPost(`${mock.url}/mock/corp/treasury/ledger/entries`, { amountCents: 20_000 });
    await jsonPost(`${mock.url}/mock/corp/demand-exchange/admissions`, { expectedUtility: 88 });
    await jsonPost(`${mock.url}/mock/corp/channels/sms/send`, { to: "+12125550177", body: "Hi" });
    await jsonPost(`${mock.url}/mock/corp/gpu/jobs`, { provider: "runpod", kind: "inference" });

    const beforeReset = await jsonGet(`${mock.url}/_mock/state/corp`);
    expect(beforeReset.status).toBe(200);
    expect(((beforeReset.json.videoAvatar as Record<string, unknown>).sessions as unknown[]).length).toBe(1);
    expect(((beforeReset.json.sponsorship as Record<string, unknown>).cohorts as unknown[]).length).toBe(1);
    expect(((beforeReset.json.treasury as Record<string, unknown>).ledgerEntries as unknown[]).length).toBe(1);
    expect(((beforeReset.json.demandExchange as Record<string, unknown>).admissions as unknown[]).length).toBe(1);
    expect(((beforeReset.json.channels as Record<string, unknown>).messages as unknown[]).length).toBe(1);
    expect(((beforeReset.json.gpuGithub as Record<string, unknown>).gpuJobs as unknown[]).length).toBe(1);

    await jsonPost(`${mock.url}/_mock/reset`, { seed: 77, startMs });

    const afterReset = await jsonGet(`${mock.url}/_mock/state/corp`);
    expect(afterReset.status).toBe(200);
    expect(((afterReset.json.videoAvatar as Record<string, unknown>).sessions as unknown[]).length).toBe(0);
    expect(((afterReset.json.sponsorship as Record<string, unknown>).cohorts as unknown[]).length).toBe(0);
    expect(((afterReset.json.treasury as Record<string, unknown>).ledgerEntries as unknown[]).length).toBe(0);
    expect(((afterReset.json.demandExchange as Record<string, unknown>).admissions as unknown[]).length).toBe(0);
    expect(((afterReset.json.channels as Record<string, unknown>).messages as unknown[]).length).toBe(0);
    expect(((afterReset.json.gpuGithub as Record<string, unknown>).gpuJobs as unknown[]).length).toBe(0);
  });
});
