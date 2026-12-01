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

  async function setupWorker(phoneLineType: "postpaid" | "voip", claimStatus: "approved" | "quarantined") {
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
      handleOrEmailHmac: `worker:${phoneLineType}:${claimStatus}`,
      displayLabel: "Gate Worker",
      phoneE164: "+12125550199",
      channel: "email",
      role: "creator",
      city: "nyc",
      lowestAge: 27,
    });
    await store.createAntiFraudClaim({
      campaignId: campaign.id,
      personKey: human.handleOrEmailHmac,
      workerId: human.id,
      phoneLineType,
      vestingTier: 4,
      amountCents: 100,
      status: claimStatus,
      reason: claimStatus === "quarantined" ? "sybil_cluster_quarantined" : null,
    });
    const task = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "AntiFraud Gate Shift",
      briefText: "Gate check shift",
      vendorChannel: "craigslist",
      assigneeHumanId: human.id,
      assigneeAgeYears: 27,
      amountCents: 10_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const engine = new CrowdsourcingEngine({ store, clock });
    return { store, engine, task };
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
});
