import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import {
  AGE_EVIDENCE_SUBJECT_MISMATCH,
  AgeAuthority,
  type AgeEvidence,
  AutonomousCorporation,
  corpRequest,
  TreasuryHttpClient,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function fundedCorp(seed: string): AutonomousCorporation {
  const corp = new AutonomousCorporation({ clock: new SimClock(START_MS), seed });
  expect(corp.treasury.meterCashflow(5_000_000, 0, 1_000).ok).toBe(true);
  return corp;
}

const PAYOUT = {
  recipientAge: 28,
  amountCents: 1_000,
  rail: "StripeConnect",
  isUsResident: true,
  isOssContractor: false,
  explicitOptIn: false,
} as const;

describe("AgeAuthority subject binding: caller evidence cannot rebind the adult gate", () => {
  it("a flagged minor cannot pass any engine by naming another person, or nobody, in ageEvidence", async () => {
    const corp = fundedCorp("subject-binding");
    expect(corp.ageAuthority.resolve({ personId: "liar_1", statedAge: 16 }).isMinor).toBe(true);
    corp.demandExchange.registerMerchant("m_1", "Merchant");
    const campaign = corp.missions.createCampaign({ title: "Check-in mission", city: "nyc", tier1PayoutCents: 0 });
    expect(campaign.ok).toBe(true);
    if (!campaign.ok) return;
    const campaignId = campaign.campaign.campaignId;

    // One attempt at every engine entry point that takes caller-supplied ageEvidence for a named subject.
    let n = 0;
    const attemptAll = async (subjectId: string, ageEvidence: AgeEvidence | undefined): Promise<boolean[]> => {
      n += 1;
      const results: Array<{ ok: boolean }> = [
        corp.treasury.disbursePayout({ ...PAYOUT, recipientId: subjectId, ageEvidence }),
        corp.treasury.issueUnits({ holderId: subjectId, poolSide: "PatronPool", holderKind: "HumanHolder", holderAge: 28, grantBps: 10, ageEvidence }),
        corp.treasury.castAssemblyVote({
          proposalId: `asm_bind_${n}`, voterId: subjectId, voterAge: 28, tenureDays: 90, hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 10, choice: "for", ageEvidence,
        }),
        corp.demandExchange.admitStage1({ merchantId: "m_1", memberId: subjectId, memberAge: 28, expectedUtility: 90, holdoutBucket: 50, ageEvidence }),
        corp.computePool.assignBatch({
          contributorId: subjectId, contributorAge: 28, tier: "WebGPU", hasMemberPii: false, hasMinorData: false, rewardCents: 100, ageEvidence,
        }),
        corp.missions.submitProof({
          campaignId, promoterId: subjectId, promoterAge: 28, phoneNumber: "+12125550142", phoneLineType: "mobile",
          ftcDisclosed: true, sentimentConditioned: false, qrCode: `qr_${n}`, nonce: `n_${n}`, mediaHash: `h_${n}`, ageEvidence,
        }),
        corp.videoOutreach.scheduleCall({
          counterpartyName: "Venue Owner", counterpartyId: subjectId, kind: "OutreachSalesB2B", relationship: "PreExistingWarm",
          accreditedVerified: false, recipientAge: 28, isB2BContact: true, hasExplicitOptIn: true, onSuppressionList: false, ageEvidence,
        }),
        await corp.modelFlywheel.registerAdultKey(subjectId, 28, undefined, ageEvidence),
      ];
      return results.map((r) => r.ok);
    };
    const all = (ok: boolean) => Array.from({ length: 8 }, () => ok);

    // Control: the same calls succeed for a real adult, so a refusal below is the age gate and nothing else.
    expect(await attemptAll("control_adult", { personId: "control_adult" })).toEqual(all(true));

    const rebinds: AgeEvidence[] = [
      { personId: "clean_adult" },
      { personId: undefined },
      { personId: "   " },
      { personId: "clean_adult", birthDate: "1990-01-01", statedAge: 36 },
    ];
    for (const ageEvidence of rebinds) {
      expect(await attemptAll("liar_1", ageEvidence)).toEqual(all(false));
    }

    // Nothing was paid, granted or counted for the minor, and no record was created for the named adult.
    expect(corp.treasury.getPayouts().map((p) => p.recipientId)).toEqual(["control_adult"]);
    expect(corp.treasury.listHolders().map((h) => h.holderId)).toEqual(["control_adult"]);
    expect(corp.treasury.getAssemblyVotes().map((v) => v.voterId)).toEqual(["control_adult"]);
    expect(corp.computePool.listBatches().map((b) => b.contributorId)).toEqual(["control_adult"]);
    expect(corp.ageAuthority.getRecord("clean_adult")).toBeUndefined();
    expect(corp.ageAuthority.getRecord("liar_1")?.priorReadings).toContain(16);
  });

  it("evidence naming another person is refused with its own code and writes no record for either person", () => {
    const auth = new AgeAuthority({ clock: new SimClock(START_MS) });
    const res = auth.assertAdultSubject({ personId: "subject_a", statedAge: 30 }, { personId: "other_b", statedAge: 30 }, "Test gate");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe(AGE_EVIDENCE_SUBJECT_MISMATCH);
      expect(res.resolution.isAdultVerified).toBe(false);
    }
    expect(auth.getRecord("subject_a")).toBeUndefined();
    expect(auth.getRecord("other_b")).toBeUndefined();
  });

  it("the action's declared age stays a reading when evidence states a different age", () => {
    const auth = new AgeAuthority({ clock: new SimClock(START_MS) });
    // Declared 16 on the action, 30 in the evidence: youngest wins and the disagreement is a conflict.
    const res = auth.assertAdultSubject({ personId: "p_1", statedAge: 16 }, { statedAge: 30 }, "Test gate");
    expect(res.ok).toBe(false);
    expect(res.resolution.effectiveAge).toBe(16);
    expect(res.resolution.ageConflict).toBe(true);
    expect(auth.getRecord("p_1")?.priorReadings).toEqual([16, 30]);
  });

  it("matching, absent and subject-less evidence still pass a real adult", () => {
    const corp = fundedCorp("subject-binding-ok");
    const dob = { birthDate: "1996-04-12", statedAge: 30 };
    expect(corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_1", ageEvidence: { personId: "adult_1", ...dob } }).ok).toBe(true);
    expect(corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_1", ageEvidence: { personId: " adult_1 ", ...dob } }).ok).toBe(true);
    expect(corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_1", ageEvidence: dob }).ok).toBe(true);
    expect(corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_1" }).ok).toBe(true);
    expect(corp.ageAuthority.getRecord("adult_1")).toMatchObject({ birthDate: "1996-04-12", ageConflict: false, priorReadings: [30] });

    // No subject on the action: the evidence's own person id is used, as before.
    const auth = new AgeAuthority({ clock: new SimClock(START_MS) });
    auth.resolve({ personId: "minor_2", statedAge: 15 });
    expect(auth.assertAdultSubject({ statedAge: 30 }, { personId: "minor_2" }, "Test gate").ok).toBe(false);
    expect(auth.assertAdultSubject({ statedAge: 30 }, undefined, "Test gate").ok).toBe(true);
  });

  it("a reviewer cannot sign off a protected change by pointing reviewerAgeEvidence at another person", () => {
    const corp = fundedCorp("subject-binding-signoff");
    corp.ageAuthority.resolve({ personId: "minor_reviewer", statedAge: 16 });
    const proposal = corp.selfEvolution.clusterDemand({
      topic: "billing change", summary: "Protected change awaiting sign-off", clusterSize: 20,
      changedPaths: ["packages/platform/src/billing.ts"],
    });
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) return;
    const res = corp.selfEvolution.mergeWithHumanSignOff(proposal.proposal.proposalId, "minor_reviewer", true, {
      personId: "clean_adult", birthDate: "1990-01-01",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe(AGE_EVIDENCE_SUBJECT_MISMATCH);
  });
});

describe("caller-supplied ids cannot replace a settled record", () => {
  it("a paid compute batch id cannot be re-assigned and paid again", () => {
    const corp = fundedCorp("dup-batch-paid");
    const assign = () => corp.computePool.assignBatch({
      batchId: "b_fixed", contributorId: "adult_c", contributorAge: 30, tier: "WebGPU",
      hasMemberPii: false, hasMinorData: false, rewardCents: 500,
    });
    const first = assign();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(corp.computePool.verifyBatch("b_fixed", { toplocHash: first.batch.expectedToplocHash }).ok).toBe(true);
    expect(corp.computePool.payBatch("b_fixed").ok).toBe(true);

    const replay = assign();
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe("DUPLICATE_BATCH_ID");
    expect(corp.computePool.payBatch("b_fixed").ok).toBe(false);
    expect(corp.computePool.getTotalPaidCents()).toBe(500);
    expect(corp.computePool.getPayoutLedger()).toHaveLength(1);
    expect(corp.computePool.getBatch("b_fixed")?.state.phase).toBe("BatchPaid");
  });

  it("a rejected compute batch cannot be resurrected with a caller-chosen expected digest", () => {
    const corp = fundedCorp("dup-batch-rejected");
    const input = {
      batchId: "b_rej", contributorId: "adult_c", contributorAge: 30, tier: "WebGPU",
      hasMemberPii: false, hasMinorData: false, rewardCents: 500,
    } as const;
    expect(corp.computePool.assignBatch(input).ok).toBe(true);
    expect(corp.computePool.verifyBatch("b_rej", { toplocHash: "00" }).ok).toBe(false);
    expect(corp.computePool.getBatch("b_rej")?.state.phase).toBe("BatchRejected");

    const again = corp.computePool.assignBatch({ ...input, expectedToplocHash: "aa" });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("DUPLICATE_BATCH_ID");
    const verify = corp.computePool.verifyBatch("b_rej", { toplocHash: "aa" });
    expect(verify.ok).toBe(false);
    if (!verify.ok) expect(verify.code).toBe("BATCH_REJECTED");
    expect(corp.computePool.payBatch("b_rej").ok).toBe(false);
    expect(corp.computePool.getTotalPaidCents()).toBe(0);
  });

  it("a replayed payoutId does not disburse or debit twice", () => {
    const corp = fundedCorp("dup-payout");
    const before = corp.treasury.getState().cashCents;
    const input = { ...PAYOUT, recipientAge: 30, recipientId: "adult_a", payoutId: "pay_fixed" };
    expect(corp.treasury.disbursePayout(input).ok).toBe(true);
    const replay = corp.treasury.disbursePayout(input);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe("DUPLICATE_PAYOUT_ID");
    expect(corp.treasury.getPayouts()).toHaveLength(1);
    expect(corp.treasury.getState().cashCents).toBe(before - 1_000);
    expect(corp.treasury.getState().fiatPayoutsCount).toBe(1);
    // Engine-generated ids are unaffected.
    expect(corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_a" }).ok).toBe(true);
    expect(corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_a" }).ok).toBe(true);
    expect(corp.treasury.verifyInvariants()).toBe(true);
  });

  it("re-creating a campaign id does not reset its micro-boost spend", () => {
    const corp = fundedCorp("dup-campaign");
    const create = () => corp.missions.createCampaign({
      campaignId: "msn_fixed", title: "Check-in mission", city: "nyc", tier1PayoutCents: 0, microBoostCapCents: 1_000,
    });
    expect(create().ok).toBe(true);
    expect(corp.missions.recordMicroBoost({ campaignId: "msn_fixed", armId: "arm_a", amountCents: 900 }).ok).toBe(true);
    const again = create();
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("DUPLICATE_CAMPAIGN_ID");
    const over = corp.missions.recordMicroBoost({ campaignId: "msn_fixed", armId: "arm_a", amountCents: 900 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.code).toBe("BANDIT_BOOST_CAP_EXCEEDED");
  });

  it("deal, proposal, call, offer and proof ids are single-use", () => {
    const corp = fundedCorp("dup-others");

    const cohort = corp.sponsorship.createCohortCard({
      city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 30, minMemberAge: 24, summary: "Adult cohort",
    });
    expect(cohort.ok).toBe(true);
    if (!cohort.ok) return;
    const deal = () => corp.sponsorship.proposeDeal({
      dealId: "deal_fixed", cohortId: cohort.cohort.cohortId, sponsorName: "Cafe", eventName: "Coffee morning",
      escrowCents: 50_000, pitchText: "Sponsor a coffee morning for an adult cohort.",
    });
    expect(deal().ok).toBe(true);
    expect(deal()).toMatchObject({ ok: false, code: "DUPLICATE_DEAL_ID" });

    const proposal = () => corp.selfEvolution.clusterDemand({
      proposalId: "evo_fixed", topic: "billing change", summary: "Protected change", clusterSize: 20,
      changedPaths: ["packages/platform/src/billing.ts"],
    });
    const p1 = proposal();
    expect(p1.ok).toBe(true);
    expect(proposal()).toMatchObject({ ok: false, code: "DUPLICATE_PROPOSAL_ID" });
    if (p1.ok) expect(corp.selfEvolution.getProposal("evo_fixed")?.createdAtMs).toBe(p1.proposal.createdAtMs);

    corp.demandExchange.registerMerchant("m_dup", "Merchant");
    const offer = () => corp.demandExchange.admitStage1({
      offerId: "off_fixed", merchantId: "m_dup", memberId: "adult_m", memberAge: 30, expectedUtility: 90, holdoutBucket: 50,
    });
    expect(offer().ok).toBe(true);
    expect(offer()).toMatchObject({ ok: false, code: "DUPLICATE_OFFER_ID" });

    const call = () => corp.videoOutreach.scheduleCall({
      callId: "call_fixed", counterpartyName: "Venue Owner", counterpartyId: "adult_v", kind: "OutreachSalesB2B",
      relationship: "PreExistingWarm", accreditedVerified: false, recipientAge: 30, isB2BContact: true,
      hasExplicitOptIn: true, onSuppressionList: false,
    });
    expect(call().ok).toBe(true);
    expect(call()).toMatchObject({ ok: false, code: "DUPLICATE_CALL_ID" });

    const campaign = corp.missions.createCampaign({ title: "Check-in mission", city: "nyc", tier1PayoutCents: 0 });
    expect(campaign.ok).toBe(true);
    if (!campaign.ok) return;
    const proof = (n: number) => corp.missions.submitProof({
      proofId: "prf_fixed", campaignId: campaign.campaign.campaignId, promoterId: "adult_p", promoterAge: 30,
      phoneNumber: "+12125550143", phoneLineType: "mobile", ftcDisclosed: true, sentimentConditioned: false,
      qrCode: `qr_dup_${n}`, nonce: `nonce_dup_${n}`, mediaHash: `hash_dup_${n}`,
    });
    expect(proof(1).ok).toBe(true);
    expect(proof(2)).toMatchObject({ ok: false, code: "DUPLICATE_PROOF_ID" });
  });
});

describe("treasury and HTTP client input boundaries", () => {
  it("meterCashflow returns a result instead of throwing on non-finite or overflowing amounts", () => {
    const corp = fundedCorp("cashflow-bounds");
    const before = corp.treasury.getState();
    for (const [rev, cost, mau] of [
      [Number.POSITIVE_INFINITY, 0, 1],
      [Number.NaN, 0, 1],
      [0, Number.POSITIVE_INFINITY, 1],
      [0, 0, Number.NaN],
      [Number.MAX_SAFE_INTEGER, 0, 1],
      [2 ** 60, 0, 1],
    ] as const) {
      const res = corp.treasury.meterCashflow(rev, cost, mau);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_CASHFLOW_INPUT");
    }
    expect(corp.treasury.getState()).toEqual(before);
    expect(corp.treasury.verifyInvariants()).toBe(true);
    expect(corp.treasury.meterCashflow(100, 50, 10).ok).toBe(true);
  });

  it("corpRequest never sends the bearer token or session to a host named by the path", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch;
    const opts = { baseUrl: "http://127.0.0.1:4900/mock/corp/treasury", bearerToken: "corp-test-token", session: "s1", fetchImpl };

    for (const path of ["https://attacker.example/collect", "http://attacker.example/collect", "//attacker.example/collect", "accounts", "/\\attacker.example"]) {
      await expect(corpRequest(opts, "GET", path)).rejects.toThrow(/base-relative/);
    }
    expect(seen).toEqual([]);

    await corpRequest(opts, "GET", "/accounts", undefined, { limit: 5 });
    await new TreasuryHttpClient(opts).listTransfers({ limit: 2 });
    expect(seen).toEqual([
      { url: "http://127.0.0.1:4900/mock/corp/treasury/accounts?limit=5", authorization: "Bearer corp-test-token" },
      { url: "http://127.0.0.1:4900/mock/corp/treasury/transfers?limit=2", authorization: "Bearer corp-test-token" },
    ]);
  });
});
