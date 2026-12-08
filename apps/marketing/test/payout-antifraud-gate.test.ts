import { describe, expect, test } from "vitest";
import { CrowdsourcingEngine } from "../src/crowdsourcing.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import type { Clock } from "../src/types.ts";

// Proof payout must consult the anti-fraud gate (evaluateAntiFraudPayout)
// before money moves. Approval facts in the proof request body are
// self-attested, so a worker the anti-fraud ledger already flags
// (VoIP line, quarantined sybil cluster) must not be auto-paid.
describe("proof payout anti-fraud gate", () => {
  const fixedNow = Date.parse("2026-12-01T12:00:00.000Z");
  const clock: Clock = { now: () => fixedNow };
  const hashKey = "test-platform-hash-key-antifraud-gate!";

  async function setupWorker(
    phoneLineType: "postpaid" | "voip" | "prepaid",
    claimStatus: "approved" | "quarantined",
    opts?: {
      tier?: 1 | 2 | 3 | 4;
      amountCents?: number;
      extraClaims?: readonly { amountCents: number; status: "approved" | "vesting" }[];
    },
  ) {
    const store = new MemoryMarketingStore({ clock, hashKey });
    const campaign = await store.createCampaign({
      slug: "antifraud-gate-test",
      name: "AntiFraud Gate Test",
      city: "nyc",
      appId: "slop",
      status: "active",
      monthlyBudgetCents: 1_000_000,
      dailyCapCents: 1_000_000,
      maxTaskCents: 1_000_000,
      billingArmed: true,
    });
    const human = await store.upsertHuman({
      handleOrEmailHmac: `worker:${phoneLineType}:${claimStatus}:${opts?.tier ?? 4}:${opts?.amountCents ?? 10_000}`,
      displayLabel: "Gate Worker",
      phoneE164: "+12125550199",
      channel: "email",
      role: "creator",
      city: "nyc",
      lowestAge: 27,
    });
    await store.createAntiFraudClaim({
      campaignId: campaign.id,
      personKey: human.id,
      workerId: human.id,
      phoneLineType,
      vestingTier: 4,
      amountCents: 100,
      status: claimStatus,
      reason: claimStatus === "quarantined" ? "sybil_cluster_quarantined" : null,
    });
    for (const extra of opts?.extraClaims ?? []) {
      await store.createAntiFraudClaim({
        campaignId: campaign.id,
        personKey: human.id,
        workerId: human.id,
        phoneLineType,
        vestingTier: 4,
        amountCents: extra.amountCents,
        status: extra.status,
        reason: null,
      });
    }
    const task = await store.createTask({
      campaignId: campaign.id,
      tier: opts?.tier ?? 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "AntiFraud Gate Shift",
      briefText: "Gate check shift",
      vendorChannel: "craigslist",
      assigneeHumanId: human.id,
      assigneeAgeYears: 27,
      amountCents: opts?.amountCents ?? 10_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const engine = new CrowdsourcingEngine({ store, clock });
    return { store, engine, task, worker: human };
  }

  const inventedProof = {
    proofKind: "street_shift" as const,
    evidenceUrl: "https://cdn.example.com/invented.jpg",
    checkinMediaHashes: ["sha256-invented-1", "sha256-invented-2"],
    qrScansCount: 10,
    verifiedSignupsCount: 3,
    ftcDisclosed: true,
    geoTimeValid: true,
    likenessReleaseOk: true,
    workerAge: 27,
  };

  test("VoIP worker with invented proof hashes is not auto-paid", async () => {
    const { store, engine, task } = await setupWorker("voip", "approved");
    const res = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError ?? "").toContain("ANTIFRAUD_BLOCKED");
    expect(res.payoutError ?? "").toContain("voip_blocked");
    const after = await store.getTask(task.id);
    expect(after?.status).not.toBe("paid");
  });

  test("quarantined-cluster worker is not auto-paid", async () => {
    const { store, engine, task } = await setupWorker("postpaid", "quarantined");
    const res = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError ?? "").toContain("ANTIFRAUD_BLOCKED");
    expect(res.payoutError ?? "").toContain("sybil_cluster_quarantined");
    const after = await store.getTask(task.id);
    expect(after?.status).not.toBe("paid");
  });

  test("clean postpaid worker still gets paid", async () => {
    const { store, engine, task } = await setupWorker("postpaid", "approved");
    const res = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(res.approved).toBe(true);
    expect(res.payoutAuthorized).toBe(true);
    const after = await store.getTask(task.id);
    expect(after?.status).toBe("paid");
  });

  // Tier 0-1 tasks are strictly non-payable ($0); Tier 2-3 tasks must NEVER bypass
  // anti-fraud vesting holds or the $20 consumer lifetime cap; only Tier 4 contractor/wage
  // tasks are exempt from the consumer referral lifetime cap.
  test("tier-1 payout is strictly blocked ($0) and tier-2 payout enforces the $20 consumer lifetime cap (no tier: 4 bypass)", async () => {
    const t1 = await setupWorker("postpaid", "approved", {
      tier: 1,
      amountCents: 500,
    });
    const t1Res = await t1.engine.submitAndEvaluateProof({ taskId: t1.task.id, ...inventedProof });
    expect(t1Res.approved).toBe(true);
    expect(t1Res.payoutAuthorized).toBe(false);
    expect(t1Res.payoutError ?? "").toContain("vesting_tier_not_payable");
    expect((await t1.store.getTask(t1.task.id))?.status).not.toBe("paid");

    const { store, engine, task } = await setupWorker("postpaid", "approved", {
      tier: 2,
      amountCents: 2_500,
    });
    const res = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(res.approved).toBe(true);
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError ?? "").toContain("lifetime_person_cap_exceeded_2000c");
    const after = await store.getTask(task.id);
    expect(after?.status).not.toBe("paid");
  });

  test("tier-3 payout above $20 consumer cap is blocked while tier-4 contractor wage pays", async () => {
    const t3 = await setupWorker("postpaid", "approved", {
      tier: 3,
      amountCents: 33_000,
    });
    const t3Res = await t3.engine.submitAndEvaluateProof({ taskId: t3.task.id, ...inventedProof });
    expect(t3Res.approved).toBe(true);
    expect(t3Res.payoutAuthorized).toBe(false);
    expect(t3Res.payoutError ?? "").toContain("lifetime_person_cap_exceeded_2000c");
    expect((await t3.store.getTask(t3.task.id))?.status).not.toBe("paid");

    const t4 = await setupWorker("postpaid", "approved", {
      tier: 4,
      amountCents: 33_000,
    });
    const t4Res = await t4.engine.submitAndEvaluateProof({ taskId: t4.task.id, ...inventedProof });
    expect(t4Res.approved).toBe(true);
    expect(t4Res.payoutAuthorized).toBe(true);
    expect((await t4.store.getTask(t4.task.id))?.status).toBe("paid");
  });

  test("prior consumer-bonus lifetime total enforces the $20 cap on tier-2..3 tasks but not tier-4 contractor wages", async () => {
    const t2 = await setupWorker("postpaid", "approved", {
      tier: 2,
      amountCents: 1_500,
      extraClaims: [
        { amountCents: 1_000, status: "approved" },
        { amountCents: 500, status: "vesting" },
      ],
    });
    const t2Res = await t2.engine.submitAndEvaluateProof({ taskId: t2.task.id, ...inventedProof });
    expect(t2Res.approved).toBe(true);
    expect(t2Res.payoutAuthorized).toBe(false);
    expect(t2Res.payoutError ?? "").toContain("lifetime_person_cap_exceeded_2000c");
    expect((await t2.store.getTask(t2.task.id))?.status).not.toBe("paid");

    const t4 = await setupWorker("postpaid", "approved", {
      tier: 4,
      amountCents: 2_500,
      extraClaims: [
        { amountCents: 3_000, status: "approved" },
        { amountCents: 2_000, status: "vesting" },
      ],
    });
    const t4Res = await t4.engine.submitAndEvaluateProof({ taskId: t4.task.id, ...inventedProof });
    expect(t4Res.approved).toBe(true);
    expect(t4Res.payoutAuthorized).toBe(true);
    expect((await t4.store.getTask(t4.task.id))?.status).toBe("paid");
  });

  test("worker over the W-9 annual threshold requires W-9 verification before paying", async () => {
    const { store, engine, task, worker } = await setupWorker("postpaid", "approved", {
      tier: 4,
      amountCents: 25_000,
      extraClaims: [
        { amountCents: 25_000, status: "approved" },
        { amountCents: 25_000, status: "approved" },
        { amountCents: 25_000, status: "approved" },
      ],
    });
    const blocked = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(blocked.approved).toBe(true);
    expect(blocked.payoutAuthorized).toBe(false);
    expect(blocked.payoutError ?? "").toContain("w9_required_over_50000c");
    expect((await store.getTask(task.id))?.status).not.toBe("paid");

    await store.markHumanW9Verified(worker.id, true);
    const cleared = await engine.submitAndEvaluateProof({
      taskId: task.id,
      ...inventedProof,
      checkinMediaHashes: ["hash-w9-cleared-1", "hash-w9-cleared-2"],
    });
    expect(cleared.approved).toBe(true);
    expect(cleared.payoutAuthorized).toBe(true);
    const after = await store.getTask(task.id);
    expect(after?.status).toBe("paid");
  });

  test("worker over the W-9 threshold on a VoIP line is still blocked", async () => {
    const { store, engine, task } = await setupWorker("voip", "approved", {
      tier: 4,
      amountCents: 25_000,
      extraClaims: [
        { amountCents: 25_000, status: "approved" },
        { amountCents: 25_000, status: "approved" },
        { amountCents: 25_000, status: "approved" },
      ],
    });
    const res = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError ?? "").toContain("voip_blocked");
    const after = await store.getTask(task.id);
    expect(after?.status).not.toBe("paid");
  });

  test("prepaid worker above the MVNO cap is still blocked", async () => {
    const { store, engine, task } = await setupWorker("prepaid", "approved", {
      tier: 2,
      amountCents: 10_000,
    });
    const res = await engine.submitAndEvaluateProof({ taskId: task.id, ...inventedProof });
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError ?? "").toContain("prepaid_mvno_cap_exceeded_200c");
    const after = await store.getTask(task.id);
    expect(after?.status).not.toBe("paid");
  });
});
