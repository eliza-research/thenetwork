import { expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SlopCashBridge } from "../src/slop-cash-bridge.ts";
import { MemoryMarketingStore } from "../src/store.ts";

test("only the current assignee's proof can appear in a preview or prepare a settlement", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 1));
  const store = new MemoryMarketingStore({ clock });
  const campaign = await store.createCampaign({
    slug: "oss-review", name: "OSS", city: "nyc", appId: "ntwrk", status: "active",
    monthlyBudgetCents: 100_000, dailyCapCents: 50_000, maxTaskCents: 25_000,
    billingArmed: true, slopCashEnabled: true,
  });
  const worker = await store.upsertHuman({
    handleOrEmailHmac: "worker", displayLabel: "Dev", channel: "email", role: "creator", city: "nyc", lowestAge: 29,
  });
  const hired = await store.createTask({
    campaignId: campaign.id, tier: 4, taskKind: "oss_dev_bounty", city: "nyc",
    title: "Fix parser", briefText: "Merged PR", vendorChannel: "slop_cash",
    assigneeHumanId: worker.id, assigneeAgeYears: 29, amountCents: 10_000,
    payoutRail: "slop_cash", slopCashEnvEnabled: true, status: "hired",
  });
  const submitted = await store.createProof({
    taskId: hired.id, proofKind: "oss_pr_merge", evidenceUrl: "https://example.com/pull/7",
    ftcDisclosed: true, geoTimeValid: true, shiftDone: true,
  });
  const { task, proof } = await store.evaluateProof(submitted.id, { workerAge: 29, workerBanned: false });
  const disabled = new SlopCashBridge({ store, env: {} });
  const bridge = new SlopCashBridge({ store, env: { MARKETING_SLOP_CASH_ENABLED: "1" }, configEnabled: true });
  expect(disabled.previewHook(task, proof).outcome).toMatchObject({
    proofEvidenceUrl: submitted.evidenceUrl, proofVerified: true,
  });
  for (const target of [{ ...task, id: "other-task" }, { ...task, assigneeHumanId: "other-worker" },
    { ...task, assigneeHumanId: null }]) {
    expect(disabled.previewHook(target, proof).outcome).toMatchObject({ proofVerified: false, proofEvidenceUrl: null });
    const input = { campaign, task: target, proof, workerAge: 29 };
    await expect(disabled.settleHook(input)).rejects.toMatchObject({ code: "SLOP_CASH_DISABLED" });
    await expect(bridge.settleHook(input)).rejects.toMatchObject({ code: "PROOF_NOT_VERIFIED" });
    expect(await store.getSlopCashHookByTask(target.id)).toBeNull();
  }
  await expect(bridge.settleHook({ campaign, task, proof, workerAge: 29 })).resolves.toMatchObject({
    settled: false, settlementStatus: "pending_settlement",
  });
});
