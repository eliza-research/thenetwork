// spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"; spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { MockNetworkCoreBridge, type NetworkCoreBridge } from "../src/network-bridge.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

const QUALIFIED_NYC_REPLY =
  "SCREEN-NYC 18+ confirmed. Closest stop is Union Square subway, 3 years street team and event promo experience, portfolio clip https://example.com/clip-1.";

function mustHash(
  kind: "email" | "handle" | "phone",
  value: string,
  env: Record<string, string | undefined>,
): string {
  const digest = keyedContactHash(kind, value, env);
  if (!digest) throw new Error(`Expected keyedContactHash for ${kind}:${value}`);
  return digest;
}

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

describe("Crowdsourcing applicant screening, task assignment, and proof worker-safety gates", () => {
  test("POST /api/humans/:id/screen blocks minor-suppressed, stopped, and banned applicants without overwriting minor age", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T15:00:00.000Z"));
    const hashKey = "crowdsourcing-screen-safety-key-32b!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
    };
    const store = await makeStore("cs_screen_safety", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-screen-safety",
      name: "NYC Screen Safety",
      city: "nyc",
      appId: "peon",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 25_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      status: "active",
    });
    const openTask = await store.createTask({
      campaignId: campaign.id,
      tier: 3,
      taskKind: "digital_outreach",
      city: "nyc",
      title: "NYC Neighborhood Outreach",
      briefText: "Verified 18+ adult task",
      vendorChannel: "internal",
      amountCents: 3_000,
      status: "posted_or_emailed",
    });

    // 1. Minor text without numeric age records isMinor suppression while lowestAge stays null.
    const minorApplicant = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "minor-school-applicant", env),
      displayLabel: "High School Applicant",
      contactEmail: "minor.school@example.test",
      channel: "email",
      role: "applicant",
      city: "nyc",
    });
    const firstMinorRes = await fetch(`${srv.url}/api/humans/${minorApplicant.id}/screen`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        replyText: "Hi, I'm a high school junior in Manhattan looking for weekend shifts.",
      }),
    });
    expect(firstMinorRes.status).toBe(400);
    expect(await firstMinorRes.json()).toMatchObject({
      screen: { passed: false, decision: "rejected_underage" },
    });
    expect((await store.getHuman(minorApplicant.id))?.lowestAge).toBeNull();

    // Retry from the same minor claiming adult age 24 must stay rejected_underage, preserve lowestAge=null, and leave openTask unassigned.
    const retryMinorRes = await fetch(`${srv.url}/api/humans/${minorApplicant.id}/screen`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        replyText: QUALIFIED_NYC_REPLY,
        statedAge: 24,
        taskId: openTask.id,
      }),
    });
    expect(retryMinorRes.status).toBe(400);
    expect(await retryMinorRes.json()).toMatchObject({
      screen: {
        passed: false,
        optedOut: false,
        decision: "rejected_underage",
        reasons: ["worker_must_be_18_plus"],
      },
      task: null,
    });
    expect((await store.getHuman(minorApplicant.id))?.lowestAge).toBeNull();
    expect(await store.getTask(openTask.id)).toMatchObject({
      status: "posted_or_emailed",
      assigneeHumanId: null,
    });

    // 2. Stopped applicant is rejected_opt_out and cannot be hired onto openTask.
    const stoppedApplicant = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", "stopped.worker@example.test", env),
      displayLabel: "Stopped Applicant",
      contactEmail: "stopped.worker@example.test",
      channel: "email",
      role: "applicant",
      city: "nyc",
    });
    const stopRes = await fetch(`${srv.url}/api/humans/${stoppedApplicant.id}/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "user_requested_stop" }),
    });
    expect(stopRes.status).toBe(200);

    const stoppedScreenRes = await fetch(`${srv.url}/api/humans/${stoppedApplicant.id}/screen`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        replyText: QUALIFIED_NYC_REPLY,
        statedAge: 26,
        taskId: openTask.id,
      }),
    });
    expect(stoppedScreenRes.status).toBe(400);
    expect(await stoppedScreenRes.json()).toMatchObject({
      screen: { passed: false, optedOut: true, decision: "rejected_opt_out" },
      task: null,
    });

    // 3. Banned applicant is rejected with human_banned (preserving ban stopReason) and cannot be hired onto openTask.
    const bannedApplicant = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", "banned.worker@example.test", env),
      displayLabel: "Banned Applicant",
      contactEmail: "banned.worker@example.test",
      channel: "email",
      role: "applicant",
      city: "nyc",
    });
    const banRes = await fetch(`${srv.url}/api/humans/${bannedApplicant.id}/ban`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "fraudulent_proof_history" }),
    });
    expect(banRes.status).toBe(200);

    const bannedScreenRes = await fetch(`${srv.url}/api/humans/${bannedApplicant.id}/screen`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        replyText: QUALIFIED_NYC_REPLY,
        statedAge: 27,
        taskId: openTask.id,
      }),
    });
    expect(bannedScreenRes.status).toBe(400);
    expect(await bannedScreenRes.json()).toMatchObject({
      screen: {
        passed: false,
        optedOut: false,
        decision: "rejected_opt_out",
        reasons: ["human_banned"],
      },
      task: null,
    });
    expect(await store.getHuman(bannedApplicant.id)).toMatchObject({
      banned: true,
      stopped: true,
      stopReason: "fraudulent_proof_history",
    });
    expect(await store.getTask(openTask.id)).toMatchObject({
      status: "posted_or_emailed",
      assigneeHumanId: null,
    });

    // 4. Control: eligible adult applicant passes screening and is hired onto openTask.
    const eligibleApplicant = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", "eligible.worker@example.test", env),
      displayLabel: "Eligible Adult",
      contactEmail: "eligible.worker@example.test",
      channel: "email",
      role: "applicant",
      city: "nyc",
    });
    const eligibleRes = await fetch(`${srv.url}/api/humans/${eligibleApplicant.id}/screen`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        replyText: QUALIFIED_NYC_REPLY,
        statedAge: 26,
        taskId: openTask.id,
      }),
    });
    expect(eligibleRes.status).toBe(200);
    expect(await eligibleRes.json()).toMatchObject({
      screen: { passed: true, decision: "auto_hire", score: 100 },
      task: { id: openTask.id, status: "hired", assigneeHumanId: eligibleApplicant.id },
    });
  });

  test("POST /api/humans/:id/screen never re-opens or reassigns hired, paid, or cancelled tasks", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T15:30:00.000Z"));
    const hashKey = "crowdsourcing-task-lock-key-32bytes!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
    };
    const store = await makeStore("cs_task_lock", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-no-double-pay",
      name: "NYC No Double Pay",
      city: "nyc",
      appId: "peon",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 30_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      status: "active",
    });

    const workerA = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", "workera@example.test", env),
      displayLabel: "Worker A",
      contactEmail: "workera@example.test",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 28,
    });
    const workerB = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", "workerb@example.test", env),
      displayLabel: "Worker B",
      contactEmail: "workerb@example.test",
      channel: "email",
      role: "applicant",
      city: "nyc",
      lowestAge: 29,
    });

    const paidTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Paid SoHo Shift",
      briefText: "SoHo shift",
      vendorChannel: "internal",
      assigneeHumanId: workerA.id,
      assigneeAgeYears: 28,
      amountCents: 4_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const hiredTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Already Hired Shift",
      briefText: "Union Square shift",
      vendorChannel: "internal",
      assigneeHumanId: workerA.id,
      assigneeAgeYears: 28,
      amountCents: 3_500,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const cancelledTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Cancelled Shift",
      briefText: "Cancelled shift",
      vendorChannel: "internal",
      amountCents: 3_500,
      payoutRail: "fiat_stripe",
      status: "cancelled",
    });

    const firstProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: paidTask.id,
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/proof-worker-a-1",
        checkinMediaHashes: ["sha256:worker-a-media-1", "sha256:worker-a-media-2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
        payoutIdempotencyKey: "payout:paid-task:worker-a",
      }),
    });
    expect(firstProofRes.status).toBe(201);
    expect((await store.getTask(paidTask.id))?.status).toBe("paid");
    expect((await store.getCampaign(campaign.id))?.dailySpentCents).toBe(4_000);

    // Screening Worker B against paidTask, hiredTask, and cancelledTask must NOT reassign or reopen any of them.
    for (const lockedTask of [paidTask, hiredTask, cancelledTask]) {
      const screenRes = await fetch(`${srv.url}/api/humans/${workerB.id}/screen`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          replyText: QUALIFIED_NYC_REPLY,
          statedAge: 29,
          taskId: lockedTask.id,
        }),
      });
      expect(screenRes.status).toBe(200);
      expect(await screenRes.json()).toMatchObject({
        screen: { passed: true, decision: "auto_hire" },
        task: null,
      });
    }

    expect(await store.getTask(paidTask.id)).toMatchObject({
      status: "paid",
      assigneeHumanId: workerA.id,
    });
    expect(await store.getTask(hiredTask.id)).toMatchObject({
      status: "hired",
      assigneeHumanId: workerA.id,
    });
    expect(await store.getTask(cancelledTask.id)).toMatchObject({
      status: "cancelled",
      assigneeHumanId: null,
    });
  });

  test("POST /api/proofs rejects minor-suppressed and bridge-fenced minor/banned workers while still paying opted-out adult workers", async () => {
    const clock = new SimClock(Date.parse("2026-12-13T16:00:00.000Z"));
    const hashKey = "crowdsourcing-proof-safety-key-32b!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
    };
    const store = await makeStore("cs_proof_safety", clock, hashKey);

    const fencedMinorHash = mustHash("email", "bridge.minor@example.test", env);
    const fencedBannedHash = mustHash("email", "bridge.banned@example.test", env);
    const fencedNonBanHash = mustHash("email", "bridge.member@example.test", env);
    const baseBridge = new MockNetworkCoreBridge({ clock, env });
    const bridge: NetworkCoreBridge = {
      checkContactFence: (query) => {
        if (query.contactHash === fencedMinorHash || query.email === "bridge.minor@example.test") {
          return Promise.resolve({
            allowed: false,
            globallyStopped: false,
            knownMinor: true,
            banned: false,
            recycledHold: false,
            reason: "platform_known_minor",
            source: "platform_pg",
          });
        }
        if (query.contactHash === fencedBannedHash || query.email === "bridge.banned@example.test") {
          return Promise.resolve({
            allowed: false,
            globallyStopped: false,
            knownMinor: false,
            banned: true,
            recycledHold: false,
            reason: "platform_banned_member",
            source: "platform_pg",
          });
        }
        if (query.contactHash === fencedNonBanHash || query.email === "bridge.member@example.test") {
          return Promise.resolve({
            allowed: false,
            globallyStopped: false,
            knownMinor: false,
            banned: false,
            recycledHold: false,
            alreadyMember: true,
            reason: "contact_fence_blocked",
            source: "platform_pg",
          });
        }
        return Promise.resolve({
          allowed: true,
          globallyStopped: false,
          knownMinor: false,
          banned: false,
          recycledHold: false,
          source: "platform_pg",
        });
      },
      getDemandAndPressure: () => baseBridge.getDemandAndPressure(),
      getSupplyDemandK5: () => baseBridge.getSupplyDemandK5(),
      shouldThrottleIntake: () => baseBridge.shouldThrottleIntake(),
      getVenueClosureSignals: () => baseBridge.getVenueClosureSignals(),
      recordOperationalCost: () => baseBridge.recordOperationalCost(),
      recordCostLedgerEntry: () => baseBridge.recordCostLedgerEntry(),
      ping: () => baseBridge.ping(),
    };

    const srv = await createMarketingServer({
      store,
      bridge,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-proof-safety",
      name: "NYC Proof Safety",
      city: "nyc",
      appId: "peon",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 30_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      status: "active",
    });

    // 1. Tier-3 worker with email minor suppression recorded after hiring must fail proof & payout.
    const tier3MinorWorker = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "tier3-worker-handle", env),
      displayLabel: "Tier3 Worker",
      contactEmail: "tier3.minor@example.test",
      channel: "email",
      role: "creator",
      city: "nyc",
      lowestAge: 23,
    });
    const tier3Task = await store.createTask({
      campaignId: campaign.id,
      tier: 3,
      taskKind: "digital_outreach",
      city: "nyc",
      title: "Tier 3 Paid Task",
      briefText: "Outreach sprint",
      vendorChannel: "internal",
      assigneeHumanId: tier3MinorWorker.id,
      assigneeAgeYears: 23,
      amountCents: 2_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    await store.recordContactSuppression({
      contactHash: mustHash("email", "tier3.minor@example.test", env),
      reason: "late_minor_disclosure",
      sourceChannel: "email",
      isMinor: true,
    });

    const tier3ProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: tier3Task.id,
        proofKind: "event_checkin",
        evidenceUrl: "https://example.com/proof-tier3-minor",
        checkinMediaHashes: ["sha256:t3-m1", "sha256:t3-m2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
      }),
    });
    expect(tier3ProofRes.status).toBe(400);
    expect(await tier3ProofRes.json()).toMatchObject({
      approved: false,
      payoutAuthorized: false,
      rejectionReason: "worker_underage_or_invalid_age",
    });

    // 2. Tier-4 worker flagged as knownMinor on NetworkCoreBridge must fail proof & payout.
    const bridgeMinorWorker = await store.upsertHuman({
      handleOrEmailHmac: fencedMinorHash,
      displayLabel: "Bridge Minor Worker",
      contactEmail: "bridge.minor@example.test",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 22,
    });
    const bridgeMinorTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Bridge Minor Task",
      briefText: "Street shift",
      vendorChannel: "internal",
      assigneeHumanId: bridgeMinorWorker.id,
      assigneeAgeYears: 22,
      amountCents: 4_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });

    const bridgeMinorProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: bridgeMinorTask.id,
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/proof-bridge-minor",
        checkinMediaHashes: ["sha256:bm-1", "sha256:bm-2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
      }),
    });
    expect(bridgeMinorProofRes.status).toBe(400);
    expect(await bridgeMinorProofRes.json()).toMatchObject({
      approved: false,
      payoutAuthorized: false,
      rejectionReason: "worker_underage_or_invalid_age",
    });

    // 3. Tier-4 worker flagged as banned on NetworkCoreBridge must fail proof & payout.
    const bridgeBannedWorker = await store.upsertHuman({
      handleOrEmailHmac: fencedBannedHash,
      displayLabel: "Bridge Banned Worker",
      contactEmail: "bridge.banned@example.test",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 25,
    });
    const bridgeBannedTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Bridge Banned Task",
      briefText: "Street shift",
      vendorChannel: "internal",
      assigneeHumanId: bridgeBannedWorker.id,
      assigneeAgeYears: 25,
      amountCents: 4_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });

    const bridgeBannedProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: bridgeBannedTask.id,
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/proof-bridge-banned",
        checkinMediaHashes: ["sha256:bb-1", "sha256:bb-2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
      }),
    });
    expect(bridgeBannedProofRes.status).toBe(400);
    expect(await bridgeBannedProofRes.json()).toMatchObject({
      approved: false,
      payoutAuthorized: false,
      rejectionReason: "worker_banned",
    });
    expect((await store.getCampaign(campaign.id))?.dailySpentCents).toBe(0);

    // 4. Control: adult worker who opted out of outreach after being hired still gets paid for completed work.
    const stoppedAdultWorker = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", "stopped.adult@example.test", env),
      displayLabel: "Stopped Adult Worker",
      contactEmail: "stopped.adult@example.test",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 30,
      stopped: true,
    });
    const stoppedAdultTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Completed Shift Before Opt-Out",
      briefText: "Street shift",
      vendorChannel: "internal",
      assigneeHumanId: stoppedAdultWorker.id,
      assigneeAgeYears: 30,
      amountCents: 3_500,
      payoutRail: "fiat_stripe",
      status: "hired",
    });

    const stoppedAdultProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: stoppedAdultTask.id,
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/proof-stopped-adult",
        checkinMediaHashes: ["sha256:sa-1", "sha256:sa-2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
      }),
    });
    expect(stoppedAdultProofRes.status).toBe(201);
    expect(await stoppedAdultProofRes.json()).toMatchObject({
      approved: true,
      payoutAuthorized: true,
      task: { id: stoppedAdultTask.id, status: "paid" },
    });

    // 5. Adult workers with non-ban suppressions ("opted_out", "social_polite_refusal", "hard_bounce_webhook")
    //    or non-ban bridge blocks ("contact_fence_blocked") stay contact-blocked on screening but remain payable on proof.
    for (const [idx, reason] of [
      "opted_out",
      "social_polite_refusal",
      "hard_bounce_webhook",
    ].entries()) {
      const email = `nonban.${idx}@example.test`;
      const worker = await store.upsertHuman({
        handleOrEmailHmac: mustHash("email", email, env),
        displayLabel: `Non-Ban Suppressed Worker ${idx}`,
        contactEmail: email,
        channel: "email",
        role: "street_worker",
        city: "nyc",
        lowestAge: 27,
      });
      await store.recordContactSuppression({
        contactHash: mustHash("email", email, env),
        reason,
        sourceChannel: "email",
        isMinor: false,
      });
      const screenRes = await fetch(`${srv.url}/api/humans/${worker.id}/screen`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          replyText: QUALIFIED_NYC_REPLY,
          statedAge: 27,
        }),
      });
      expect(screenRes.status).toBe(400);
      expect(await screenRes.json()).toMatchObject({
        screen: { passed: false, optedOut: true, decision: "rejected_opt_out" },
      });

      const task = await store.createTask({
        campaignId: campaign.id,
        tier: 4,
        taskKind: "street_fliering",
        city: "nyc",
        title: `Completed Shift (${reason})`,
        briefText: "Street shift",
        vendorChannel: "internal",
        assigneeHumanId: worker.id,
        assigneeAgeYears: 27,
        amountCents: 2_500,
        payoutRail: "fiat_stripe",
        status: "hired",
      });
      const proofRes = await fetch(`${srv.url}/api/proofs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskId: task.id,
          proofKind: "street_shift",
          evidenceUrl: `https://example.com/proof-nonban-${idx}`,
          checkinMediaHashes: [`sha256:nb-${idx}-1`, `sha256:nb-${idx}-2`],
          ftcDisclosed: true,
          geoTimeValid: true,
          shiftDone: true,
          phoneLineType: "mobile",
        }),
      });
      expect(proofRes.status).toBe(201);
      expect(await proofRes.json()).toMatchObject({
        approved: true,
        payoutAuthorized: true,
        task: { id: task.id, status: "paid" },
      });
    }

    const fencedMemberWorker = await store.upsertHuman({
      handleOrEmailHmac: fencedNonBanHash,
      displayLabel: "Bridge Non-Ban Fenced Worker",
      contactEmail: "bridge.member@example.test",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 29,
    });
    const fencedMemberTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Completed Shift (Bridge Non-Ban Fence)",
      briefText: "Street shift",
      vendorChannel: "internal",
      assigneeHumanId: fencedMemberWorker.id,
      assigneeAgeYears: 29,
      amountCents: 2_500,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const fencedMemberProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: fencedMemberTask.id,
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/proof-fenced-member",
        checkinMediaHashes: ["sha256:fm-1", "sha256:fm-2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
      }),
    });
    expect(fencedMemberProofRes.status).toBe(201);
    expect(await fencedMemberProofRes.json()).toMatchObject({
      approved: true,
      payoutAuthorized: true,
      task: { id: fencedMemberTask.id, status: "paid" },
    });

    // 6. Cross-surface explicit ban suppression ("fraudulent_proof_history") still denies payout with worker_banned.
    const explicitBanSuppressionWorker = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "fraud-suppressed-handle", env),
      displayLabel: "Cross-Surface Fraud Worker",
      contactEmail: "fraud.suppressed@example.test",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 26,
    });
    await store.recordContactSuppression({
      contactHash: mustHash("email", "fraud.suppressed@example.test", env),
      reason: "fraudulent_proof_history",
      sourceChannel: "operator_api",
      isMinor: false,
    });
    const explicitBanTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Explicit Ban Suppression Shift",
      briefText: "Street shift",
      vendorChannel: "internal",
      assigneeHumanId: explicitBanSuppressionWorker.id,
      assigneeAgeYears: 26,
      amountCents: 2_500,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const explicitBanProofRes = await fetch(`${srv.url}/api/proofs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        taskId: explicitBanTask.id,
        proofKind: "street_shift",
        evidenceUrl: "https://example.com/proof-fraud-suppressed",
        checkinMediaHashes: ["sha256:fs-1", "sha256:fs-2"],
        ftcDisclosed: true,
        geoTimeValid: true,
        shiftDone: true,
        phoneLineType: "mobile",
      }),
    });
    expect(explicitBanProofRes.status).toBe(400);
    expect(await explicitBanProofRes.json()).toMatchObject({
      approved: false,
      payoutAuthorized: false,
      rejectionReason: "worker_banned",
    });
  });
});
