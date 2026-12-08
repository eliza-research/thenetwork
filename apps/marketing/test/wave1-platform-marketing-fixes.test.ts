import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  BlooioAdapter,
  BlooioClient,
  ChannelSendError,
  selectFallbackChannel as selectBlooioFallbackChannel,
} from "../../../packages/blooio/src/index.ts";
import {
  CHANNELS,
  queueSink,
  resolveDelivery,
  selectFallbackChannel as selectNotifyFallbackChannel,
  type Channel,
  type QueueLike,
} from "../../../packages/notify/src/index.ts";
import { AutonomousCorporation } from "../../../packages/corporation/src/index.ts";
import { createServer as createObservatoryServer } from "../../observatory/src/server.ts";
import { AgentLifecycleManager } from "../src/agent-lifecycle.ts";
import { AntiFraudEngine, VESTING_HOLD_MS } from "../src/antifraud.ts";
import { CrowdsourcingEngine } from "../src/crowdsourcing.ts";
import { createMarketingServer } from "../src/server.ts";
import {
  DEFAULT_CONSUMER_PAYOUT_MODE,
  resolvePayoutRailForTask,
  SlopCashBridge,
} from "../src/slop-cash-bridge.ts";
import { MemoryMarketingStore } from "../src/store.ts";

describe("Wave 1 Platform / Marketing / Messaging / Observatory P0/P1 fixes", () => {
  const startMs = Date.parse("2026-12-01T12:00:00.000Z");

  test("1. AntiFraudEngine: Tier-1 cashout is strictly $0 (rejected by spec tier >= 2), while Tier-2 enforces D7/D14 vesting holds and unlocks after vesting", () => {
    const clock = new SimClock(startMs);
    const af = new AntiFraudEngine({ clock });
    const createdAtIso = new Date(startMs).toISOString();

    expect(VESTING_HOLD_MS.tier2TrustedPostpaid).toBe(7 * 86_400_000);
    expect(VESTING_HOLD_MS.tier2DefaultOrPrepaid).toBe(14 * 86_400_000);

    // Tier-1 is strictly non-payable ($0) both immediately and after D14 (zero drift with spec/marketingPolicy.md)
    const tier1Immediate = af.evaluateClaim({
      campaignId: "camp-t1",
      personKey: "person-t1-default",
      workerId: null,
      taskId: "task-t1-1",
      vestingTier: 1,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(tier1Immediate.status).toBe("rejected");
    expect(tier1Immediate.allowed).toBe(false);
    expect(tier1Immediate.payableCents).toBe(0);
    expect(tier1Immediate.reasons).toContain("vesting_tier_not_payable");

    // Default postpaid Tier-2: immediate cashout is $0, held until D14
    const immediateDefault = af.evaluateClaim({
      campaignId: "camp-t2",
      personKey: "person-t2-default",
      workerId: null,
      taskId: "task-t2-1",
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(immediateDefault.status).toBe("vesting");
    expect(immediateDefault.allowed).toBe(false);
    expect(immediateDefault.payableCents).toBe(0);
    expect(immediateDefault.claim.vestingTier).toBe(2);
    expect(Date.parse(immediateDefault.unlockAtIso) - startMs).toBe(14 * 86_400_000);

    // Trusted postpaid Tier-2: immediate cashout is $0, held until D7
    const immediateTrusted = af.evaluateClaim({
      campaignId: "camp-t2",
      personKey: "person-t2-trusted",
      workerId: null,
      taskId: "task-t2-2",
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      trustedOperator: true,
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(immediateTrusted.status).toBe("vesting");
    expect(immediateTrusted.payableCents).toBe(0);
    expect(Date.parse(immediateTrusted.unlockAtIso) - startMs).toBe(7 * 86_400_000);

    // After D7: trusted postpaid Tier-2 unlocks cleanly, default postpaid still vesting until D14
    clock.advance(7 * 86_400_000);
    const trustedAfterD7 = af.evaluateClaim({
      campaignId: "camp-t2",
      personKey: "person-t2-trusted",
      workerId: null,
      taskId: "task-t2-2",
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      trustedOperator: true,
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(trustedAfterD7.status).toBe("approved");
    expect(trustedAfterD7.allowed).toBe(true);
    expect(trustedAfterD7.payableCents).toBe(500);

    const defaultAtD7 = af.evaluateClaim({
      campaignId: "camp-t2",
      personKey: "person-t2-default",
      workerId: null,
      taskId: "task-t2-1",
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(defaultAtD7.status).toBe("vesting");
    expect(defaultAtD7.payableCents).toBe(0);

    // After D14: default postpaid Tier-2 unlocks cleanly; Tier-1 remains rejected ($0)
    clock.advance(7 * 86_400_000);
    const defaultAfterD14 = af.evaluateClaim({
      campaignId: "camp-t2",
      personKey: "person-t2-default",
      workerId: null,
      taskId: "task-t2-1",
      vestingTier: 2,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(defaultAfterD14.status).toBe("approved");
    expect(defaultAfterD14.allowed).toBe(true);
    expect(defaultAfterD14.payableCents).toBe(500);

    const tier1AfterD14 = af.evaluateClaim({
      campaignId: "camp-t1",
      personKey: "person-t1-default",
      workerId: null,
      taskId: "task-t1-1",
      vestingTier: 1,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(tier1AfterD14.status).toBe("rejected");
    expect(tier1AfterD14.allowed).toBe(false);
    expect(tier1AfterD14.payableCents).toBe(0);
  });

  test("1b. AntiFraudEngine propagates generic policyDecision rejections instead of masking them as 'vesting'", () => {
    const clock = new SimClock(startMs);
    const af = new AntiFraudEngine({ clock });
    const createdAtIso = new Date(startMs).toISOString();

    const tier0 = af.evaluateClaim({
      campaignId: "camp-reject",
      personKey: "person-t0",
      workerId: null,
      taskId: null,
      vestingTier: 0,
      amountCents: 500,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(tier0.status).toBe("rejected");
    expect(tier0.allowed).toBe(false);
    expect(tier0.reasons).toContain("vesting_tier_not_payable");
    expect(tier0.reasons).not.toContain("tier1_zero_instant_release");

    const zeroAmountTier2 = af.evaluateClaim({
      campaignId: "camp-reject",
      personKey: "person-zero",
      workerId: null,
      taskId: null,
      vestingTier: 2,
      amountCents: 0,
      phoneLineType: "postpaid",
      priorLifetimeCents: 0,
      annualWorkerCents: 0,
      hasW9: false,
      createdAtIso,
    });
    expect(zeroAmountTier2.status).toBe("rejected");
    expect(zeroAmountTier2.allowed).toBe(false);
    expect(zeroAmountTier2.reasons).toContain("non_positive_amount");
    expect(zeroAmountTier2.reasons).not.toContain("tier2_vesting_hold_active");
  });

  test("1c. CrowdsourcingEngine enforces Tier-1/2/3 vesting holds (no hardcoded tier: 4 bypass)", async () => {
    const clock = new SimClock(startMs);
    const store = new MemoryMarketingStore({ clock, hashKey: "test-wave1-hash-key-1234567890" });
    const campaign = await store.createCampaign({
      slug: "tier-hold-check",
      name: "Tier Hold Check",
      city: "nyc",
      appId: "friends",
      status: "active",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 50_000,
      maxTaskCents: 10_000,
      billingArmed: true,
    });
    const worker = await store.upsertHuman({
      handleOrEmailHmac: "tier-hold-worker",
      displayLabel: "Tier Worker",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 25,
    });
    const tier2Task = await store.createTask({
      campaignId: campaign.id,
      tier: 2,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Tier-2 referral mission",
      briefText: "Hand out cards",
      vendorChannel: "internal",
      assigneeHumanId: worker.id,
      assigneeAgeYears: 25,
      amountCents: 500,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    const engine = new CrowdsourcingEngine({ store, clock });
    const res = await engine.submitAndEvaluateProof({
      taskId: tier2Task.id,
      proofKind: "street_shift",
      evidenceUrl: "https://cdn.example.com/shift.jpg",
      checkinMediaHashes: ["h-t2-1", "h-t2-2"],
      ftcDisclosed: true,
      geoTimeValid: true,
      shiftDone: true,
      workerAge: 25,
      phoneLineType: "postpaid",
    });
    expect(res.approved).toBe(true);
    expect(res.payoutAuthorized).toBe(false);
    expect(res.payoutError).toContain("ANTIFRAUD_BLOCKED (vesting)");
    expect(res.payoutError).toContain("tier2_vesting_hold_active");
    expect((await store.getTask(tier2Task.id))?.status).not.toBe("paid");
  });

  test("2. AgentLifecycleManager blocks consumer OAuth, CLI, and browser subscription pooling across ALL environments (dev, test, staging, production)", async () => {
    const clock = new SimClock(startMs);
    const envs: ReadonlyArray<{ MARKETING_ENV?: string; NODE_ENV?: string }> = [
      { MARKETING_ENV: "dev" },
      { NODE_ENV: "test" },
      { MARKETING_ENV: "staging" },
      { MARKETING_ENV: "production" },
    ];
    const modes = ["oauth", "cli", "browser"] as const;
    const providers = ["chatgpt", "claude", "gemini"] as const;

    for (const env of envs) {
      for (const authMode of modes) {
        const provider = providers[modes.indexOf(authMode)];
        const store = new MemoryMarketingStore({ clock });
        const agent = await store.upsertAgent({
          id: `agent-${env.MARKETING_ENV ?? env.NODE_ENV}-${authMode}`,
          personaId: "sloane",
          displayName: "Sloane",
          appId: "slop",
          provider,
          authMode,
          sessionRef: `${authMode}:${provider}:personal`,
          sessionHealthy: true,
        });
        const oauthRunner = vi.fn().mockResolvedValue({
          ok: true,
          text: "should never run",
          model: "blocked",
          inputTokens: 1,
          outputTokens: 1,
          costMicros: 0,
        });
        const cliRunner = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "should never run", stderr: "" });
        const browserRunner = vi.fn().mockResolvedValue({
          ok: true,
          text: "should never run",
          model: "blocked",
          inputTokens: 1,
          outputTokens: 1,
          costMicros: 0,
        });
        const manager = new AgentLifecycleManager({
          store,
          clock,
          env,
          dryRun: false,
          oauthOrApiRunner: oauthRunner,
          cliRunner,
          browserRunner,
        });
        const turn = await manager.dispatchTurn(agent.id, "Draft an outreach note.", {
          dryRun: false,
          allowFailover: false,
          deterministicTaskHint: null,
        });
        expect(turn.ok).toBe(false);
        expect(turn.blockedReason).toContain("red_mode_blocked_consumer_cli_subscription");
        expect(oauthRunner).not.toHaveBeenCalled();
        expect(cliRunner).not.toHaveBeenCalled();
        expect(browserRunner).not.toHaveBeenCalled();
      }
    }
  });

  test("3. Unsettled slop.cash tasks are marked 'pending_settlement' (never 'paid' or 'slop_cash_settled'), and US/consumer payouts default cleanly to fiat_usd", async () => {
    const clock = new SimClock(startMs);
    const hashKey = "test-slop-cash-hash-key-32bytes-ok";
    const store = new MemoryMarketingStore({ clock, hashKey });

    // Consumer payout default is always fiat USD (Stripe Connect/ACH or Tremendous), zero crypto surfaced.
    expect(DEFAULT_CONSUMER_PAYOUT_MODE).toBe("fiat_usd");
    expect(resolvePayoutRailForTask({ taskKind: "street_fliering", payoutRail: "slop_cash" })).toEqual({
      payoutMode: "fiat_usd",
      payoutRail: "fiat_stripe",
      fiatProvider: "stripe_connect_ach",
      currency: "USD",
      cryptoSurfaced: false,
    });
    expect(resolvePayoutRailForTask({ taskKind: "creator_video", payoutRail: "fiat_tremendous" })).toEqual({
      payoutMode: "fiat_usd",
      payoutRail: "fiat_tremendous",
      fiatProvider: "tremendous",
      currency: "USD",
      cryptoSurfaced: false,
    });

    const campaign = await store.createCampaign({
      slug: "oss-bounty-settle",
      name: "OSS Bounty",
      city: "nyc",
      appId: "ntwrk",
      status: "active",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 50_000,
      maxTaskCents: 25_000,
      billingArmed: true,
      slopCashEnabled: true,
    });
    const dev = await store.upsertHuman({
      handleOrEmailHmac: "oss-dev-1",
      displayLabel: "OSS Dev",
      channel: "email",
      role: "creator",
      city: "nyc",
      lowestAge: 29,
    });
    const ossTask = await store.createTask({
      campaignId: campaign.id,
      tier: 4,
      taskKind: "oss_dev_bounty",
      city: "nyc",
      title: "Fix protocol parser",
      briefText: "Merged PR on develop",
      vendorChannel: "slop_cash",
      assigneeHumanId: dev.id,
      assigneeAgeYears: 29,
      amountCents: 10_000,
      payoutRail: "slop_cash",
      slopCashEnvEnabled: true,
      status: "hired",
    });

    const engine = new CrowdsourcingEngine({
      store,
      clock,
      env: { MARKETING_SLOP_CASH_ENABLED: "1" },
    });
    const proofRes = await engine.submitAndEvaluateProof({
      taskId: ossTask.id,
      proofKind: "oss_pr_merge",
      evidenceUrl: "https://github.com/eliza-research/thenetwork/pull/999",
      ftcDisclosed: true,
      geoTimeValid: true,
      shiftDone: true,
      workerAge: 29,
      phoneLineType: "postpaid",
      slopCashEnvEnabled: true,
    });
    expect(proofRes.approved).toBe(true);
    expect(proofRes.payoutAuthorized).toBe(false);
    expect(proofRes.payoutPending).toBe(true);
    expect(proofRes.settled).toBe(false);
    expect(proofRes.settlementStatus).toBe("pending_settlement");
    expect(proofRes.task.status).toBe("pending_settlement");
    expect((await store.getTask(ossTask.id))?.status).toBe("pending_settlement");

    // SlopCashBridge.settleHook & POST /api/slop-cash/settle must never log "slop_cash_settled" when settled === false
    const bridge = new SlopCashBridge({
      env: { MARKETING_SLOP_CASH_ENABLED: "1" },
      configEnabled: true,
      clock,
      store,
    });
    const hookRes = await bridge.settleHook({
      campaign,
      task: proofRes.task,
      proof: proofRes.proof,
      workerAge: 29,
    });
    expect(hookRes.settled).toBe(false);
    expect(hookRes.settlementStatus).toBe("pending_settlement");
    expect(hookRes.defaultConsumerPayoutMode).toBe("fiat_usd");

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      token: "test-token-slop-cash-settle-123456",
      slopCashConfigEnabled: true,
      env: {
        NODE_ENV: "test",
        MARKETING_SLOP_CASH_ENABLED: "1",
        PLATFORM_HASH_KEY: hashKey,
      },
    });
    try {
      const res = await fetch(`${srv.url}/api/slop-cash/settle`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${srv.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ taskId: ossTask.id, proofId: proofRes.proof.id }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        settled: boolean;
        settlementStatus: string;
        task: { status: string };
      };
      expect(body.settled).toBe(false);
      expect(body.settlementStatus).toBe("pending_settlement");
      expect(body.task.status).toBe("pending_settlement");

      const audits = (await store.listOperatorAudit(100)).filter((a) => a.targetId === ossTask.id);
      expect(audits.some((a) => a.action === "slop_cash_settled")).toBe(false);
      const pendingAudit = audits.find(
        (a) => a.actor === "operator" && a.action === "slop_cash_pending_settlement",
      );
      expect(pendingAudit).toBeDefined();
      expect(pendingAudit?.detail).toMatchObject({
        settled: false,
        settlementStatus: "pending_settlement",
      });
    } finally {
      await srv.stop();
    }
  });

  test("4. Multi-channel notify + BlooioAdapter.receipt() + selectFallbackChannel remove Blooio/iMessage SPOF", async () => {
    expect(CHANNELS).toEqual(["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp"]);

    // resolveDelivery handles new channels cleanly
    expect(resolveDelivery({ channel: "rcs" }, [], startMs).mode).toBe("thread");
    expect(resolveDelivery({ channel: "whatsapp" }, [], startMs).mode).toBe("thread");
    expect(resolveDelivery({ channel: "mcp" }, [], startMs).mode).toBe("thread");

    // Fallback selector walks imessage -> sms -> rcs -> whatsapp -> telegram -> mcp
    expect(selectNotifyFallbackChannel("imessage", { unavailable: ["imessage"] })).toBe("sms");
    expect(selectNotifyFallbackChannel("imessage", { unavailable: ["imessage", "sms"] })).toBe("rcs");
    expect(
      selectBlooioFallbackChannel("imessage", {
        unavailable: ["imessage", "sms", "rcs", "whatsapp", "telegram"],
      }),
    ).toBe("mcp");
    expect(
      selectBlooioFallbackChannel("imessage", {
        unavailable: ["imessage", "sms", "rcs", "whatsapp", "telegram", "mcp"],
      }),
    ).toBeNull();

    // queueSink preserves x.channel and routes to per-channel fallback queues when iMessage is unavailable
    const defaultEnqueued: Array<{ id: string; channel?: Channel }> = [];
    const smsEnqueued: Array<{ id: string; channel?: Channel }> = [];
    const defaultQueue: QueueLike<string> = {
      sql: "default",
      enqueue(_tx, items) {
        for (const item of items) defaultEnqueued.push({ id: item.id, channel: item.channel });
        return Promise.resolve();
      },
    };
    const smsQueue: QueueLike<string> = {
      sql: "sms",
      enqueue(_tx, items) {
        for (const item of items) smsEnqueued.push({ id: item.id, channel: item.channel });
        return Promise.resolve();
      },
    };
    const sink = queueSink(defaultQueue, {
      channelQueues: { sms: smsQueue },
      unavailableChannels: () => ["imessage"],
    });
    await sink.enqueue({
      idempotencyKey: "ntf_fallback_1",
      channel: "imessage",
      to: "+12125550101",
      text: "Your intro is ready.",
      kind: "proactive",
      timeZone: "America/New_York",
      briefId: "b1",
    });
    await sink.enqueue({
      idempotencyKey: "ntf_whatsapp_1",
      channel: "whatsapp",
      to: "+12125550102",
      text: "Your plan is confirmed.",
      kind: "transactional",
      timeZone: "America/New_York",
      briefId: "b2",
    });
    expect(smsEnqueued).toEqual([{ id: "ntf_fallback_1", channel: "sms" }]);
    expect(defaultEnqueued).toEqual([{ id: "ntf_whatsapp_1", channel: "whatsapp" }]);

    // BlooioAdapter.receipt() resolves status via getMessageStatus and maps 404 to ChannelSendError("not_found")
    const client = new BlooioClient({
      apiKey: "test-blooio-key",
      fetch: (url) => {
        const u = String(url);
        if (u.endsWith("/messages")) {
          return Promise.resolve(
            Response.json(
              { data: { id: "msg_123", chat_id: "chat_abc", status: "sent", protocol: "imessage" } },
              { status: 201 },
            ),
          );
        }
        if (u.includes("/chats/chat_abc/messages/msg_123/status")) {
          return Promise.resolve(
            Response.json(
              { data: { id: "msg_123", chat_id: "chat_abc", status: "delivered", protocol: "imessage" } },
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          Response.json({ error: { code: "not_found", message: "No such message" } }, { status: 404 }),
        );
      },
    });
    const adapter = new BlooioAdapter(client, "+12125550100");
    const sentReceipt = await adapter.send({
      to: "+12125550199",
      text: "Hello from multi-channel test",
      idempotencyKey: "tn:receipt-1",
      channel: "imessage",
    });
    expect(sentReceipt).toMatchObject({ providerMessageId: "msg_123", chatId: "chat_abc", status: "sent" });

    const lookedUp = await adapter.receipt({
      to: "+12125550199",
      text: "Hello from multi-channel test",
      idempotencyKey: "tn:receipt-1",
    });
    expect(lookedUp).toMatchObject({
      providerMessageId: "msg_123",
      chatId: "chat_abc",
      status: "delivered",
      transport: "imessage",
    });

    await expect(
      adapter.receipt({
        to: "+12125550199",
        text: "Never sent",
        idempotencyKey: "tn:missing-1",
      }),
    ).rejects.toMatchObject({ name: ChannelSendError.name, code: "not_found", status: 404 });
  });

  test("5. Observatory package.json main points to existing src/server.ts and /api/corporation/overview enforces auth + returns all 8 domains", async () => {
    const obsPkgPath = resolve(import.meta.dirname, "../../observatory/package.json");
    const obsPkg = JSON.parse(readFileSync(obsPkgPath, "utf8")) as { main?: string };
    expect(obsPkg.main).toBe("src/server.ts");
    expect(existsSync(resolve(import.meta.dirname, "../../observatory", obsPkg.main ?? ""))).toBe(true);

    const clock = new SimClock(startMs);
    const corp = new AutonomousCorporation({ clock });
    const dir = await mkdtemp(join(tmpdir(), "obs-corp-overview-"));
    const token = "obs-corp-overview-token-0123456789ab";
    const obs = await createObservatoryServer({
      port: 0,
      development: false,
      token,
      clock,
      corporation: corp,
      audit: { dir: join(dir, "audit") },
      lab: { dir: join(dir, "lab") },
      game: { seed: 2, personas: 20, days: 5, engine: "engine-v1", network: "stub", city: "nyc" },
    });
    try {
      // Unauthenticated request refused with 401
      expect((await fetch(`${obs.url}/api/corporation/overview`)).status).toBe(401);
      // Foreign Origin refused with 403
      expect(
        (
          await fetch(`${obs.url}/api/corporation/overview`, {
            headers: { authorization: `Bearer ${token}`, origin: "http://evil.example" },
          })
        ).status,
      ).toBe(403);

      // Authenticated staff request returns structured telemetry for all 8 Autonomous Corporation domains
      const res = await fetch(`${obs.url}/api/corporation/overview`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        allInvariantsHold: boolean;
        domains: Record<string, Record<string, unknown>>;
      };
      expect(body.ok).toBe(true);
      expect(body.allInvariantsHold).toBe(true);
      expect(Object.keys(body.domains).sort()).toEqual([
        "computePool",
        "demandExchange",
        "missions",
        "modelFlywheel",
        "selfEvolution",
        "sponsorship",
        "treasury",
        "videoOutreach",
      ]);
      expect(body.domains.treasury).toMatchObject({
        maxPoolShareBps: 5000,
        totalAuthorizedPoolBps: 10000,
        fiatFirstDefault: true,
        invariantsHold: true,
      });
      expect(body.domains.computePool).toMatchObject({
        fiatFirstDefault: true,
        blockedTiers: ["ConsumerOAuthPool"],
        invariantsHold: true,
      });
      expect(body.domains.missions).toMatchObject({
        tier1InstantCashCents: 0,
        ftcPart465Enforced: true,
        invariantsHold: true,
      });
      expect(body.domains.modelFlywheel).toMatchObject({
        selfHostMauCrossover: 60000,
        minorJudgeRoute: "FrontierApiRoute",
        frontierMinorJudgeLocked: true,
        minorRecordsIncluded: 0,
        invariantsHold: true,
      });
      expect(body.domains.selfEvolution).toMatchObject({
        minClusterWantK: 10,
        tier2PendingSignOffCount: 0,
        invariantsHold: true,
      });
    } finally {
      await obs.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
