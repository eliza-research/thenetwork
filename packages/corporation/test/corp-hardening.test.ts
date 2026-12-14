import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
      topic: "billing change", summary: "Protected change awaiting sign-off", clusterSize: 28,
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
      proposalId: "evo_fixed", topic: "billing change", summary: "Protected change", clusterSize: 28,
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

describe("Demand Exchange Stage 2 is bound to the recipient recorded on the offer", () => {
  const admit = (corp: AutonomousCorporation, offerId: string, memberId: string) =>
    corp.demandExchange.admitStage1({ offerId, merchantId: "m_bind", memberId, memberAge: 30, expectedUtility: 90, holdoutBucket: 50 });

  it("a recipient barred after Stage 1 cannot be delivered to by omitting or swapping memberId", () => {
    const corp = fundedCorp("dex-recipient-binding");
    corp.demandExchange.registerMerchant("m_bind", "Merchant");
    expect(admit(corp, "off_barred", "recipient_barred").ok).toBe(true);
    expect(admit(corp, "off_control", "recipient_ok").ok).toBe(true);
    expect(corp.ageAuthority.resolve({ personId: "clean_adult", statedAge: 34 }).isAdultVerified).toBe(true);

    corp.ageAuthority.barPerson("recipient_barred");
    const offerBefore = corp.demandExchange.getOffer("off_barred");
    const merchantBefore = corp.demandExchange.getMerchant("m_bind");
    expect(offerBefore?.memberId).toBe("recipient_barred");
    expect(merchantBefore?.totalBidsClearedCents).toBe(0);

    const deliver = (extra: { memberId?: string; ageEvidence?: AgeEvidence }) =>
      corp.demandExchange.deliverOffer({
        offerId: "off_barred", merchantId: "m_bind", memberAge: 30, bidCents: 700,
        conciergeText: "Neighborhood espresso flight this Friday.", ...extra,
      });
    const attempts: Array<[{ memberId?: string; ageEvidence?: AgeEvidence }, string]> = [
      [{}, "PERSON_BARRED"],
      [{ memberId: "recipient_barred" }, "PERSON_BARRED"],
      [{ memberId: "   " }, "PERSON_BARRED"],
      [{ memberId: "clean_adult" }, "OFFER_RECIPIENT_MISMATCH"],
      [{ memberId: "clean_adult", ageEvidence: { personId: "clean_adult", birthDate: "1990-01-01" } }, "OFFER_RECIPIENT_MISMATCH"],
      [{ ageEvidence: { personId: "clean_adult", birthDate: "1990-01-01" } }, AGE_EVIDENCE_SUBJECT_MISMATCH],
    ];
    for (const [extra, code] of attempts) {
      const res = deliver(extra);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe(code);
      expect(corp.demandExchange.getOffer("off_barred")).toEqual(offerBefore);
      expect(corp.demandExchange.getMerchant("m_bind")).toEqual(merchantBefore);
    }
    // The other person's record is not written by the refused attempts.
    expect(corp.ageAuthority.getRecord("clean_adult")?.barred).not.toBe(true);

    // Control: the same merchant still delivers to a recipient who is not barred, and only that bid clears.
    const ok = corp.demandExchange.deliverOffer({
      offerId: "off_control", merchantId: "m_bind", memberAge: 30, bidCents: 450, conciergeText: "Single-origin tasting on Saturday morning.",
    });
    expect(ok.ok).toBe(true);
    expect(corp.demandExchange.getMerchant("m_bind")?.totalBidsClearedCents).toBe(450);
    expect(corp.demandExchange.getOffer("off_barred")).toEqual(offerBefore);
  });

  it("Stage 1 records the identity the age gate resolved, and an offer is only delivered under its own merchant", () => {
    const corp = fundedCorp("dex-recipient-recorded");
    corp.demandExchange.registerMerchant("m_bind", "Merchant");
    corp.demandExchange.registerMerchant("m_other", "Other merchant");

    // No memberId on the action: the evidence's own person is the resolved recipient.
    const viaEvidence = corp.demandExchange.admitStage1({
      offerId: "off_ev", merchantId: "m_bind", memberAge: 30, expectedUtility: 90, holdoutBucket: 50, ageEvidence: { personId: "ev_person" },
    });
    expect(viaEvidence.ok).toBe(true);
    expect(corp.demandExchange.getOffer("off_ev")?.memberId).toBe("ev_person");
    // Padded ids are stored in the trimmed form the age authority keys on.
    expect(admit(corp, "off_pad", "  padded_person  ").ok).toBe(true);
    expect(corp.demandExchange.getOffer("off_pad")?.memberId).toBe("padded_person");

    corp.ageAuthority.barPerson("ev_person");
    const blocked = corp.demandExchange.deliverOffer({ offerId: "off_ev", merchantId: "m_bind", memberAge: 30, bidCents: 100, conciergeText: "Weekend tasting." });
    expect(blocked).toMatchObject({ ok: false, code: "PERSON_BARRED" });

    const wrongMerchant = corp.demandExchange.deliverOffer({ offerId: "off_pad", merchantId: "m_other", memberAge: 30, bidCents: 100, conciergeText: "Weekend tasting." });
    expect(wrongMerchant).toMatchObject({ ok: false, code: "OFFER_MERCHANT_MISMATCH" });
    expect(corp.demandExchange.getMerchant("m_other")?.totalBidsClearedCents).toBe(0);
    expect(corp.demandExchange.getOffer("off_pad")?.status).toBe("stage1_admitted");
  });
});

describe("generated ids never land on an occupied key", () => {
  type Made = { ok: true; id: string } | { ok: false; code: string };
  interface IdCase {
    name: string;
    prefix: string;
    duplicateCode: string;
    /** Create one record, with an explicit id or an engine-generated one. */
    make: (id: string | undefined, n: number) => Made;
    /** Everything stored under `id` (used to prove a record was not replaced). */
    read: (id: string) => unknown;
    /** Financial or lifecycle totals that a refused create must leave untouched. */
    totals: () => unknown;
  }

  function cases(corp: AutonomousCorporation): IdCase[] {
    corp.demandExchange.registerMerchant("m_ids", "Merchant");
    const cohort = corp.sponsorship.createCohortCard({
      city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 30, minMemberAge: 24, summary: "Adult cohort",
    });
    const campaign = corp.missions.createCampaign({ campaignId: "ids_campaign", title: "Check-in mission", city: "nyc", tier1PayoutCents: 0 });
    if (!cohort.ok || !campaign.ok) throw new Error("fixture setup failed");
    const fail = (r: { ok: false; code: string }): Made => ({ ok: false, code: r.code });

    return [
      {
        name: "batchId", prefix: "cmp_bat", duplicateCode: "DUPLICATE_BATCH_ID",
        make: (batchId, n) => {
          const r = corp.computePool.assignBatch({
            batchId, contributorId: `ids_contrib_${n}`, contributorAge: 30, tier: "WebGPU", hasMemberPii: false, hasMinorData: false, rewardCents: 100 + n,
          });
          return r.ok ? { ok: true, id: r.batch.batchId } : fail(r);
        },
        read: (id) => corp.computePool.getBatch(id),
        totals: () => corp.computePool.listBatches().length,
      },
      {
        name: "payoutId", prefix: "tr_pay", duplicateCode: "DUPLICATE_PAYOUT_ID",
        make: (payoutId, n) => {
          const r = corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: `ids_recipient_${n}`, amountCents: 1_000 + n, payoutId });
          return r.ok ? { ok: true, id: r.payout.payoutId } : fail(r);
        },
        read: (id) => corp.treasury.getPayouts().filter((p) => p.payoutId === id),
        totals: () => ({ state: corp.treasury.getState(), payouts: corp.treasury.getPayouts().length, ledger: corp.treasury.getLedgerEntries().length }),
      },
      {
        name: "campaignId", prefix: "msn_cmp", duplicateCode: "DUPLICATE_CAMPAIGN_ID",
        make: (campaignId, n) => {
          const r = corp.missions.createCampaign({ campaignId, title: `Mission ${n}`, city: "nyc", tier1PayoutCents: 0 });
          return r.ok ? { ok: true, id: r.campaign.campaignId } : fail(r);
        },
        read: (id) => corp.missions.listCampaigns().filter((c) => c.campaignId === id),
        totals: () => corp.missions.listCampaigns().length,
      },
      {
        name: "proofId", prefix: "msn_prf", duplicateCode: "DUPLICATE_PROOF_ID",
        make: (proofId, n) => {
          const r = corp.missions.submitProof({
            proofId, campaignId: "ids_campaign", promoterId: `ids_promoter_${n}`, promoterAge: 30,
            phoneNumber: `+1212555${String(1000 + n)}`, phoneLineType: "mobile", ftcDisclosed: true, sentimentConditioned: false,
            qrCode: `ids_qr_${n}`, nonce: `ids_nonce_${n}`, mediaHash: `ids_hash_${n}`,
          });
          return r.ok ? { ok: true, id: r.proof.proofId } : fail(r);
        },
        read: (id) => corp.missions.getProof(id),
        totals: () => Array.from({ length: 12 }, (_, i) => corp.missions.getPromoterState(`ids_promoter_${i}`)),
      },
      {
        name: "cohortId", prefix: "coh", duplicateCode: "DUPLICATE_COHORT_ID",
        make: (cohortId, n) => {
          const r = corp.sponsorship.createCohortCard({
            cohortId, city: "nyc", category: "SponsorAdultGeneral", venueTier: "VenueAdult18", cohortSize: 30 + n, minMemberAge: 24, summary: `Adult cohort ${n}`,
          });
          return r.ok ? { ok: true, id: r.cohort.cohortId } : fail(r);
        },
        read: (id) => corp.sponsorship.getCohort(id),
        totals: () => Array.from({ length: 12 }, (_, i) => corp.sponsorship.getCohort(`coh_${i}`)),
      },
      {
        name: "dealId", prefix: "deal", duplicateCode: "DUPLICATE_DEAL_ID",
        make: (dealId, n) => {
          const r = corp.sponsorship.proposeDeal({
            dealId, cohortId: cohort.cohort.cohortId, sponsorName: `Cafe ${n}`, eventName: "Coffee morning",
            escrowCents: 50_000 + n, pitchText: "Sponsor a coffee morning for an adult cohort.",
          });
          return r.ok ? { ok: true, id: r.deal.dealId } : fail(r);
        },
        read: (id) => corp.sponsorship.getDeal(id),
        totals: () => corp.sponsorship.listDeals().length,
      },
      {
        name: "proposalId", prefix: "evo_pr", duplicateCode: "DUPLICATE_PROPOSAL_ID",
        make: (proposalId, n) => {
          const r = corp.selfEvolution.clusterDemand({
            proposalId, topic: `topic ${n}`, summary: "Protected change", clusterSize: 28, changedPaths: ["packages/platform/src/billing.ts"],
          });
          return r.ok ? { ok: true, id: r.proposal.proposalId } : fail(r);
        },
        read: (id) => corp.selfEvolution.getProposal(id),
        totals: () => corp.selfEvolution.listProposals().length,
      },
      {
        name: "offerId", prefix: "dex_off", duplicateCode: "DUPLICATE_OFFER_ID",
        make: (offerId, n) => {
          const r = corp.demandExchange.admitStage1({
            offerId, merchantId: "m_ids", memberId: `ids_member_${n}`, memberAge: 30, expectedUtility: 90, holdoutBucket: 50,
          });
          return r.ok ? { ok: true, id: r.offer.offerId } : fail(r);
        },
        read: (id) => corp.demandExchange.getOffer(id),
        totals: () => ({ merchant: corp.demandExchange.getMerchant("m_ids"), offers: corp.demandExchange.listOffers().length }),
      },
      {
        name: "callId", prefix: "vid_call", duplicateCode: "DUPLICATE_CALL_ID",
        make: (callId, n) => {
          const r = corp.videoOutreach.scheduleCall({
            callId, counterpartyName: `Venue Owner ${n}`, counterpartyId: `ids_counterparty_${n}`, kind: "OutreachSalesB2B",
            relationship: "PreExistingWarm", accreditedVerified: false, recipientAge: 30, isB2BContact: true,
            hasExplicitOptIn: true, onSuppressionList: false,
          });
          return r.ok ? { ok: true, id: r.call.callId } : fail(r);
        },
        read: (id) => corp.videoOutreach.getCall(id),
        totals: () => corp.videoOutreach.listCalls().length,
      },
    ];
  }

  const seqOf = (id: string, prefix: string): number => {
    expect(id.startsWith(`${prefix}_`)).toBe(true);
    const n = Number(id.slice(prefix.length + 1));
    expect(Number.isInteger(n)).toBe(true);
    return n;
  };

  const ID_TYPES = ["batchId", "payoutId", "campaignId", "proofId", "cohortId", "dealId", "proposalId", "offerId", "callId"] as const;

  /**
   * The key the engine will try next for a generated id once a caller has made one explicit create.
   * Engines draw every id from one counter, and some creates draw more than one (a payout also draws
   * a ledger entry id, a deal also draws a message id), so the stride between two generated ids says
   * how far one explicit create moves the counter.
   */
  const nextGeneratedKeyAfterOneExplicit = (c: IdCase, firstId: string, secondId: string): string => {
    const s1 = seqOf(firstId, c.prefix);
    const s2 = seqOf(secondId, c.prefix);
    const stride = s2 - s1;
    expect(stride).toBeGreaterThanOrEqual(1);
    return `${c.prefix}_${s2 + 2 * stride - 1}`;
  };

  it("covers all 9 single-use id types", () => {
    expect(cases(fundedCorp("id-collision-coverage")).map((c) => c.name)).toEqual([...ID_TYPES]);
  });

  it.each(ID_TYPES)("%s: an explicit id the engine already generated is refused and changes nothing", (name) => {
    const c = cases(fundedCorp(`id-explicit-after-generated-${name}`)).find((x) => x.name === name)!;
    const generated = c.make(undefined, 0);
    expect(generated.ok).toBe(true);
    if (!generated.ok) return;
    seqOf(generated.id, c.prefix);
    const stored = c.read(generated.id);
    const totals = c.totals();

    expect(c.make(generated.id, 1)).toEqual({ ok: false, code: c.duplicateCode });
    expect(c.read(generated.id)).toEqual(stored);
    expect(c.totals()).toEqual(totals);
  });

  it.each(ID_TYPES)("%s: a generated id steps past an explicit id sitting on the next generated key", (name) => {
    const c = cases(fundedCorp(`id-generated-after-explicit-${name}`)).find((x) => x.name === name)!;
    const g1 = c.make(undefined, 0);
    const g2 = c.make(undefined, 1);
    expect(g1.ok && g2.ok).toBe(true);
    if (!g1.ok || !g2.ok) return;
    const predicted = nextGeneratedKeyAfterOneExplicit(c, g1.id, g2.id);

    // A caller takes the key first.
    expect(c.make(predicted, 2)).toEqual({ ok: true, id: predicted });
    const stored = c.read(predicted);
    expect(stored).toBeDefined();

    const g3 = c.make(undefined, 3);
    expect(g3.ok).toBe(true);
    if (!g3.ok) return;
    expect(g3.id).not.toBe(predicted);
    expect(new Set([g1.id, g2.id, predicted, g3.id]).size).toBe(4);
    // The generated id is the very next free key, which shows the occupied key was the candidate.
    expect(seqOf(g3.id, c.prefix)).toBe(seqOf(predicted, c.prefix) + 1);
    // The caller's record is still the caller's record, and the generated one exists beside it.
    expect(c.read(predicted)).toEqual(stored);
    expect(c.read(g3.id)).toBeDefined();
    expect(c.read(g3.id)).not.toEqual(stored);

    // Both keys stay single-use after the engine stepped past the explicit one.
    const totals = c.totals();
    expect(c.make(predicted, 4)).toEqual({ ok: false, code: c.duplicateCode });
    expect(c.make(g3.id, 5)).toEqual({ ok: false, code: c.duplicateCode });
    expect(c.totals()).toEqual(totals);
  });

  it("a payout generated around an occupied key debits exactly once and keeps one record per id", () => {
    const corp = fundedCorp("id-collision-payout-ledger");
    const c = cases(corp).find((x) => x.name === "payoutId")!;
    const pay = (payoutId?: string) => corp.treasury.disbursePayout({ ...PAYOUT, recipientAge: 30, recipientId: "adult_a", payoutId });
    const g1 = pay();
    const g2 = pay();
    if (!g1.ok || !g2.ok) throw new Error("setup payouts failed");
    const predicted = nextGeneratedKeyAfterOneExplicit(c, g1.payout.payoutId, g2.payout.payoutId);
    expect(pay(predicted).ok).toBe(true);

    const cashBefore = corp.treasury.getState().cashCents;
    const g3 = pay();
    expect(g3.ok).toBe(true);
    expect(corp.treasury.getState().cashCents).toBe(cashBefore - 1_000);
    const ids = corp.treasury.getPayouts().map((p) => p.payoutId);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    // Every id is taken exactly once: none can be replayed for a second debit.
    for (const id of ids) {
      expect(pay(id)).toMatchObject({ ok: false, code: "DUPLICATE_PAYOUT_ID" });
    }
    expect(corp.treasury.getState().cashCents).toBe(cashBefore - 1_000);
    expect(corp.treasury.verifyInvariants()).toBe(true);
  });
});

describe("corpRequest does not follow redirects", () => {
  interface Seen { method: string; url: string; headers: IncomingHttpHeaders }
  interface Reply { status: number; headers?: Record<string, string>; body?: string }
  const listen = async (handler: (seen: Seen[]) => Reply) => {
    const seen: Seen[] = [];
    const server: Server = createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      req.resume();
      const out = handler(seen);
      res.writeHead(out.status, out.headers ?? {});
      res.end(out.body ?? "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    return { seen, origin: `http://127.0.0.1:${port}`, close };
  };

  it("a redirect to another origin is refused and the target receives no request and no session", async () => {
    const target = await listen(() => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ leaked: true }) }));
    let status = 302;
    const first = await listen(() => ({ status, headers: { location: `${target.origin}/collect` } }));
    try {
      expect(new URL(first.origin).origin).not.toBe(new URL(target.origin).origin);
      const opts = { baseUrl: `${first.origin}/mock/corp/treasury`, session: "session-secret", bearerToken: "corp-test-token" };

      let expected = 0;
      for (const code of [301, 302, 303, 307, 308]) {
        status = code;
        for (const method of ["GET", "POST"] as const) {
          expected += 1;
          await expect(
            corpRequest(opts, method, "/accounts", method === "POST" ? { amountCents: 1 } : undefined),
          ).rejects.toThrow(/redirect/);
        }
      }
      await expect(new TreasuryHttpClient(opts).listTransfers({ limit: 2 })).rejects.toThrow(/redirect/);
      expected += 1;

      // The configured origin saw every request, with the session; the redirect target saw nothing.
      expect(first.seen).toHaveLength(expected);
      expect(first.seen.every((r) => r.headers["x-mock-session"] === "session-secret")).toBe(true);
      expect(target.seen).toEqual([]);
    } finally {
      await first.close();
      await target.close();
    }
  });

  it("a same-origin redirect is refused too, and a normal response still parses", async () => {
    const server = await listen((seen): Reply =>
      seen.at(-1)?.url.startsWith("/mock/corp/treasury/moved")
        ? { status: 307, headers: { location: "/mock/corp/treasury/accounts" } }
        : { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) },
    );
    try {
      const opts = { baseUrl: `${server.origin}/mock/corp/treasury`, session: "session-secret" };
      await expect(corpRequest(opts, "GET", "/moved")).rejects.toThrow(/redirect/);
      expect(server.seen.map((r) => r.url)).toEqual(["/mock/corp/treasury/moved"]);

      const ok = await corpRequest(opts, "GET", "/accounts");
      expect(ok).toMatchObject({ ok: true, status: 200, data: { ok: true } });
      expect(server.seen.at(-1)?.headers["x-mock-session"]).toBe("session-secret");
    } finally {
      await server.close();
    }
  });
});

describe("DemandExchange Stage 2 requires a resolved offer", () => {
  it("refuses an unresolved explicit offerId and leaves admitted offer, delivery count, and cleared bids unchanged", () => {
    const corp = fundedCorp("unresolved-offer-stage2");
    corp.demandExchange.registerMerchant("m_unres", "Roaster");
    const stage1 = corp.demandExchange.admitStage1({
      merchantId: "m_unres", offerId: "o_admitted", memberId: "adult_real", memberAge: 28, expectedUtility: 90, holdoutBucket: 50,
    });
    expect(stage1.ok).toBe(true);
    // Bar the real recipient after Stage 1.
    corp.ageAuthority.resolve({ personId: "adult_real", statedAge: 16 });

    const beforeMerchant = corp.demandExchange.getMerchant("m_unres")!;
    expect(beforeMerchant.state.deliveredCount).toBe(0);
    expect(beforeMerchant.totalBidsClearedCents).toBe(0);

    // An unresolved explicit offerId (including empty string) must fail with OFFER_NOT_FOUND rather than falling back.
    for (const badOfferId of ["o_does_not_exist", ""]) {
      const bad = corp.demandExchange.deliverOffer({
        merchantId: "m_unres", offerId: badOfferId, memberId: "other_adult", memberAge: 30,
        bidCents: 250, conciergeText: "Try this coffee shop nearby.",
      });
      expect(bad, `offerId=${JSON.stringify(badOfferId)}`).toMatchObject({ ok: false, code: "OFFER_NOT_FOUND" });
    }
    const afterMerchant = corp.demandExchange.getMerchant("m_unres")!;
    expect(afterMerchant.state.deliveredCount).toBe(0);
    expect(afterMerchant.totalBidsClearedCents).toBe(0);
    expect(corp.demandExchange.getOffer("o_admitted")?.status).toBe("stage1_admitted");

    // Omitting offerId when no Stage 1 admitted offer exists also fails with OFFER_NOT_FOUND.
    corp.demandExchange.registerMerchant("m_empty", "Tea");
    const noOffer = corp.demandExchange.deliverOffer({
      merchantId: "m_empty", memberId: "other_adult", memberAge: 30,
      bidCents: 200, conciergeText: "Try this tea shop nearby.",
    });
    expect(noOffer).toMatchObject({ ok: false, code: "OFFER_NOT_FOUND" });
  });
});
