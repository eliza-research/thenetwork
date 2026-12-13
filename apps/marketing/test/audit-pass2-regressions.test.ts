import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { AdAdapterRegistry } from "../src/adapters/ads.ts";
import { GmailLocalAdapter } from "../src/adapters/gmail-draft.ts";
import { PaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { AgentLifecycleManager } from "../src/agent-lifecycle.ts";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";
import { AntiFraudEngine } from "../src/antifraud.ts";
import { dispatchBdEmail, dispatchDueBdAudits, gateBdOutreach, prepareBdKitShipment, syncVenueClosuresFromBridge } from "../src/bd-engine.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { CrowdsourcingEngine } from "../src/crowdsourcing.ts";
import { MarketingAutopilotDaemon } from "../src/daemon.ts";
import { DeviceBridge } from "../src/devices/bridge.ts";
import { fetchArxivResearchers } from "../src/discovery.ts";
import { createIntakeBridge } from "../src/intake-bridge.ts";
import type { ContactFenceInput, NetworkCoreBridge } from "../src/network-bridge.ts";
import { dispatchPlatformTouch } from "../src/platform-playbooks.ts";
import { keyedContactHash, platformPhoneHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import { dispatchVipInvite, VipDiscoveryEngine } from "../src/vip-engine.ts";

const TEST_TOKEN = "audit-pass2-test-bearer-token-32bytes";
const MARKETING_HASH_KEY = "marketing-hash-key-audit-pass2-32bytes";
const PLATFORM_HASH_KEY = "platform-hash-key-audit-pass2-32bytes";
const START_MS = Date.parse("2026-12-03T18:00:00Z");

function makeStoppedBridge(blockedPhoneHash: string): NetworkCoreBridge {
  return {
    checkContactFence(input: ContactFenceInput) {
      if (input.phoneHash === blockedPhoneHash || input.contactHash === blockedPhoneHash) {
        return Promise.resolve({
          allowed: false,
          knownMinor: false,
          globallyStopped: true,
          banned: false,
          recycledHold: false,
          reason: "platform_stop",
          source: "standalone_fallback" as const,
        });
      }
      return Promise.resolve({
        allowed: true,
        knownMinor: false,
        globallyStopped: false,
        banned: false,
        recycledHold: false,
        source: "standalone_fallback" as const,
      });
    },
    getDemandAndPressure() {
      return Promise.resolve([]);
    },
    getSupplyDemandK5() {
      return Promise.resolve({
        capturedAt: new Date(START_MS).toISOString(),
        source: "standalone_fallback" as const,
        signals: [],
        anyQueuePressurePaused: false,
        anyLineRestricted: false,
      });
    },
    shouldThrottleIntake() {
      return Promise.resolve({ paused: false });
    },
    getVenueClosureSignals() {
      return Promise.resolve([]);
    },
    recordOperationalCost() {
      return Promise.resolve(true);
    },
    recordCostLedgerEntry() {
      return Promise.resolve(true);
    },
    ping() {
      return Promise.resolve({ ok: true, mode: "standalone_fallback" as const, bridgeFunctionsPresent: true });
    },
  };
}

describe("audit pass2 marketing regressions", () => {
  test("#2 & #11: ad launch requires real campaign, resume enforces lockdown/billing/caps/externalRef/dry_run, and all 6 routes return 404 on unknown campaignId", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const fetchCalls: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];
    const stubFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, method: init?.method ?? "GET", redirect: init?.redirect });
      return Promise.resolve(
        new Response(JSON.stringify({ id: "meta_ext_1", success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_HASH_KEY,
      MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311",
    };
    const adAdapters = new AdAdapterRegistry({ env, clock, fetchFn: stubFetch });
    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
      adAdapters,
      env,
    });
    const headers = {
      authorization: `Bearer ${TEST_TOKEN}`,
      "content-type": "application/json",
    };
    try {
      const noCampRes = await fetch(`${server.url}/api/ads/campaigns`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          platform: "meta",
          appId: "ntwrk",
          city: "nyc",
          name: "Zero campaign launch",
          dailyBudgetCents: 2500,
          destinationUrl: "https://ntwrk.party/nyc",
        }),
      });
      expect(noCampRes.status).toBe(400);
      expect(await noCampRes.json()).toMatchObject({ code: "NO_CAMPAIGN_AVAILABLE" });

      const parent = await store.createCampaign({
        slug: "pass2-nyc",
        name: "Pass2 NYC",
        appId: "ntwrk",
        city: "nyc",
        monthlyBudgetCents: 500_000,
        dailyCapCents: 100_000,
        maxTaskCents: 50_000,
        status: "active",
        riskDial: "balanced",
        billingArmed: true,
      });

      const unknownCampaignId = "camp_does_not_exist_999";
      const sixRoutePayloads: Array<{ path: string; body: Record<string, unknown> }> = [
        {
          path: "/api/ads/campaigns",
          body: {
            campaignId: unknownCampaignId,
            platform: "meta",
            appId: "ntwrk",
            city: "nyc",
            name: "Unknown camp ad",
            dailyBudgetCents: 2000,
            destinationUrl: "https://ntwrk.party/nyc",
          },
        },
        {
          path: "/api/print/fliers",
          body: {
            campaignId: unknownCampaignId,
            provider: "printful",
            quantity: 50,
            productSpec: "5x7 Flier",
            artworkUrl: "https://ntwrk.party/art.png",
            shipToName: "Ops",
            shipToAddress: "100 Main St",
            shipToCity: "New York",
            shipToState: "NY",
            shipToPostalCode: "10012",
          },
        },
        {
          path: "/api/bounties",
          body: {
            campaignId: unknownCampaignId,
            title: "SoHo drop",
            description: "Place cards at cafes.",
            city: "nyc",
            locationHint: "SoHo",
            budgetCents: 3000,
          },
        },
        {
          path: "/api/events/luma",
          body: {
            campaignId: unknownCampaignId,
            title: "Coffee Meetup",
            description: "Neighborhood coffee.",
            startIso: "2026-12-10T15:00:00Z",
            city: "nyc",
            venueName: "Balthazar",
          },
        },
        {
          path: "/api/discovery/convert",
          body: {
            campaignId: unknownCampaignId,
            city: "nyc",
            target: "bd",
            lead: {
              source: "google_places",
              title: "Cafe Test",
              city: "nyc",
            },
          },
        },
        {
          path: "/api/playbooks/dispatch",
          body: {
            campaignId: unknownCampaignId,
            platform: "x",
            city: "nyc",
            contactIdentifier: "@alice_nyc",
            bodyText: "Hello from NYC",
          },
        },
      ];
      for (const req of sixRoutePayloads) {
        const res = await fetch(`${server.url}${req.path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(req.body),
        });
        expect(res.status, req.path).toBe(404);
        expect(await res.json(), req.path).toMatchObject({ code: "NOT_FOUND" });
      }

      const badStartRes = await fetch(`${server.url}/api/events/luma`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: parent.id,
          title: "Bad Date Event",
          description: "Invalid start date.",
          startIso: "not-a-valid-date",
          city: "nyc",
          venueName: "Cafe",
        }),
      });
      expect(badStartRes.status).toBe(400);

      const badRangeRes = await fetch(`${server.url}/api/events/luma`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: parent.id,
          title: "Bad Range Event",
          description: "End before start.",
          startIso: "2026-12-10T15:00:00Z",
          endIso: "2026-12-10T14:00:00Z",
          city: "nyc",
          venueName: "Cafe",
        }),
      });
      expect(badRangeRes.status).toBe(400);

      const failedAd = await store.createAdCampaign({
        campaignId: parent.id,
        platform: "meta",
        appId: "ntwrk",
        city: "nyc",
        name: "Failed launch",
        dailyBudgetCents: 2000,
        destinationUrl: "https://ntwrk.party/nyc",
        status: "failed",
        externalRef: null,
        metadata: {},
      });
      const pauseMissingRef = await fetch(`${server.url}/api/ads/campaigns/${failedAd.id}/pause`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(pauseMissingRef.status).toBe(400);
      expect(await pauseMissingRef.json()).toMatchObject({ code: "MISSING_EXTERNAL_REF" });

      const resumeMissingRef = await fetch(`${server.url}/api/ads/campaigns/${failedAd.id}/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(resumeMissingRef.status).toBe(400);
      expect(await resumeMissingRef.json()).toMatchObject({ code: "MISSING_EXTERNAL_REF" });
      expect(fetchCalls).toHaveLength(0);

      const activeAd = await store.createAdCampaign({
        campaignId: parent.id,
        platform: "meta",
        appId: "ntwrk",
        city: "nyc",
        name: "Paused ad",
        dailyBudgetCents: 2500,
        destinationUrl: "https://ntwrk.party/nyc",
        status: "paused",
        externalRef: "meta_ext_1",
        metadata: { accountId: "act_1" },
      });

      await store.setRiskDial(parent.id, "lockdown", true);
      const lockedResume = await fetch(`${server.url}/api/ads/campaigns/${activeAd.id}/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(lockedResume.status).toBe(403);
      expect(fetchCalls).toHaveLength(0);

      await store.setRiskDial(parent.id, "balanced", false);
      const unarmedResume = await fetch(`${server.url}/api/ads/campaigns/${activeAd.id}/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(unarmedResume.status).toBe(403);
      expect(fetchCalls).toHaveLength(0);
    } finally {
      await server.stop();
    }

    const dryClock = new SimClock(START_MS);
    const dryStore = new MemoryMarketingStore({ clock: dryClock, hashKey: MARKETING_HASH_KEY });
    const dryParent = await dryStore.createCampaign({
      slug: "dry-nyc",
      name: "Dry NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const dryAd = await dryStore.createAdCampaign({
      campaignId: dryParent.id,
      platform: "meta",
      appId: "ntwrk",
      city: "nyc",
      name: "Dry resume ad",
      dailyBudgetCents: 2500,
      destinationUrl: "https://ntwrk.party/nyc",
      status: "paused",
      externalRef: "meta_dry_1",
      metadata: {},
    });
    const dryEnv = { NODE_ENV: "test", MARKETING_ENV: "dev", MARKETING_HASH_KEY };
    const dryServer = await createMarketingServer({
      store: dryStore,
      clock: dryClock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
      adAdapters: new AdAdapterRegistry({ env: dryEnv, clock: dryClock }),
      env: dryEnv,
    });
    try {
      const dryResume = await fetch(`${dryServer.url}/api/ads/campaigns/${dryAd.id}/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(dryResume.status).toBe(200);
      expect(await dryResume.json()).toMatchObject({
        ok: true,
        result: { mode: "dry_run" },
        campaign: { status: "dry_run" },
      });
    } finally {
      await dryServer.stop();
    }
  });

  test("#3: Blooio STOP webhook stores keyed primary + legacy alias, cancels outreach across hashes, persists compliance and invalidates cache", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_HASH_KEY,
      PLATFORM_HASH_KEY,
      BLOOIO_WEBHOOK_SECRET: "blooio-test-secret",
    };
    const phone = "+12125550199";
    const keyedHash = keyedContactHash("phone", phone, env)!;
    const legacyHash = createHmac("sha256", PLATFORM_HASH_KEY).update(phone).digest("hex");
    expect(keyedHash).not.toBe(legacyHash);

    const camp = await store.createCampaign({
      slug: "blooio-stop-nyc",
      name: "Blooio Stop NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const outreachAgent = await store.upsertAgent({
      personaId: "operator",
      displayName: "Blooio Agent",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
      sessionRef: "api:surplus:blooio",
      dailyTurnCap: 50,
      turnsUsedToday: 0,
      status: "idle",
    });
    const humanKeyed = await store.upsertHuman({
      role: "creator",
      displayLabel: "Keyed Human",
      handleOrEmailHmac: keyedHash,
      channel: "email",
      city: "nyc",
      lowestAge: 28,
    });
    const humanLegacy = await store.upsertHuman({
      role: "creator",
      displayLabel: "Legacy Human",
      handleOrEmailHmac: legacyHash,
      channel: "email",
      city: "nyc",
      lowestAge: 28,
    });
    const msgKeyed = await store.createOutreachMessage({
      campaignId: camp.id,
      agentId: outreachAgent.id,
      humanId: humanKeyed.id,
      channel: "email",
      tier: 1,
      bodySummary: "Follow up keyed",
      leakCheckPass: true,
      desiredStatus: "queued",
    });
    const msgLegacy = await store.createOutreachMessage({
      campaignId: camp.id,
      agentId: outreachAgent.id,
      humanId: humanLegacy.id,
      channel: "email",
      tier: 1,
      bodySummary: "Follow up legacy",
      leakCheckPass: true,
      desiredStatus: "queued",
    });

    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
      env,
    });
    try {
      const payload = JSON.stringify({ event: "message.received", data: { from: phone, text: "STOP" } });
      const sig = createHmac("sha256", env.BLOOIO_WEBHOOK_SECRET).update(payload).digest("hex");
      const res = await fetch(`${server.url}/api/webhooks/blooio`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-signature": sig,
        },
        body: payload,
      });
      expect(res.status).toBe(200);
      expect(await store.isContactSuppressed(keyedHash)).not.toBeNull();
      expect(await store.isContactSuppressed(legacyHash)).not.toBeNull();
      expect(msgKeyed.status).toBe("queued");
      expect(msgLegacy.status).toBe("queued");
      const updatedKeyed = await store.getOutreachMessage(msgKeyed.id);
      const updatedLegacy = await store.getOutreachMessage(msgLegacy.id);
      expect(updatedKeyed?.status).toBe("blocked_stop");
      expect(updatedLegacy?.status).toBe("blocked_stop");
      const persistedBreakers = await store.getRuntimeState("compliance:breakers");
      expect(persistedBreakers).not.toBeNull();
    } finally {
      await server.stop();
    }
  });

  test("#4: linked platform STOP blocks all 5 contact-fence callers", async () => {
    const clock = new SimClock(START_MS);
    const env = { NODE_ENV: "test", MARKETING_HASH_KEY, PLATFORM_HASH_KEY };
    const store = new MemoryMarketingStore({ clock, hashKey: PLATFORM_HASH_KEY });
    const phone = "+12125550155";
    const email = "stopped-person@example.test";
    const pHash = platformPhoneHash(phone, PLATFORM_HASH_KEY)!;
    const emailHmac = keyedContactHash("email", email, env)!;
    const bridge = makeStoppedBridge(pHash);

    await store.createCampaign({
      slug: "fence-nyc",
      name: "Fence NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const human = await store.upsertHuman({
      role: "creator",
      displayLabel: "Linked Person",
      handleOrEmailHmac: emailHmac,
      contactEmail: email,
      phoneE164: phone,
      channel: "email",
      city: "nyc",
      lowestAge: 28,
    });

    const crowdsourcing = new CrowdsourcingEngine({ store, bridge, clock, env });
    const screened = await crowdsourcing.screenApplicantReply({
      humanId: human.id,
      city: "nyc",
      replyText: "I am 28 and excited to join in Manhattan this Friday!",
      statedAge: 28,
      filterToken: "manhattan",
    });
    expect(screened.passed).toBe(false);
    expect(screened.decision).toBe("rejected_opt_out");

    const store2 = new MemoryMarketingStore({ clock, hashKey: PLATFORM_HASH_KEY });
    const camp2 = await store2.createCampaign({
      slug: "fence-nyc-2",
      name: "Fence NYC 2",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const human2 = await store2.upsertHuman({
      id: "hm-fence-two",
      role: "creator",
      displayLabel: "Linked Person 2",
      handleOrEmailHmac: emailHmac,
      contactEmail: email,
      phoneE164: phone,
      channel: "email",
      city: "nyc",
      lowestAge: 28,
    });

    const lifecycle = new AgentLifecycleManager({
      store: store2,
      bridge,
      clock,
      env: { ...env, MARKETING_LIVE_AGENTS: "1" },
      dryRun: false,
      enableDeterministicRouter: false,
      enablePromptCache: false,
      llmClient: {
        chat: () =>
          Promise.resolve(
            `\`\`\`json\n${JSON.stringify({
              action: "draft_outreach",
              targetHumanId: human2.id,
              channel: "email",
              subject: "Hello",
              body: "Checking in on your schedule.",
            })}\n\`\`\``,
          ),
      },
    });
    await store2.upsertAgent({
      personaId: "operator",
      displayName: "Fence Agent",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
      sessionRef: "api:surplus:fence",
      dailyTurnCap: 50,
      turnsUsedToday: 0,
      status: "idle",
    });
    const tick = await lifecycle.runAutopilotTick(camp2.id, { forceIdle: true });
    expect(tick.executedActions).toEqual([
      expect.objectContaining({
        kind: "draft_outreach",
        executed: false,
        reason: "contact_fence_blocked:platform_stop",
      }),
    ]);

    const playbook = await dispatchPlatformTouch({
      store: store2,
      bridge,
      clock,
      env,
      campaignId: camp2.id,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: email,
      identifierKind: "email",
      interactionKind: "outreach_dm",
      bodyText: "Quick note about our local dinner.",
      isCold: false,
      dryRun: true,
    });
    expect(playbook.allowed).toBe(false);

    const bdGate = await gateBdOutreach({
      deal: {
        id: "deal_1",
        campaignId: camp2.id,
        contactEmail: email,
        businessPhone: null,
        city: "nyc",
      },
      store: store2,
      bridge,
      clock,
      isQuietHours: false,
      env,
    });
    expect(bdGate.allowed).toBe(false);

    const intake = createIntakeBridge({ store: store2, bridge, clock, env });
    const scored = await intake.scoreAndRecordCandidate({
      campaignId: camp2.id,
      city: "nyc",
      targetAppId: "ntwrk",
      sourcePlatform: "luma",
      contactIdentifier: email,
      identifierKind: "email",
      statedAge: 28,
      replyOrBioText: "Software engineer in Brooklyn building coffee clubs, confirmed for Tuesday at 6pm.",
      valueDelivered: true,
      explicitPositiveSignal: true,
    });
    expect(scored.recommendedStatus).toBe("suppressed");

    const store3 = new MemoryMarketingStore({ clock, hashKey: PLATFORM_HASH_KEY });
    const camp3 = await store3.createCampaign({
      slug: "fence-nyc-3",
      name: "Fence NYC 3",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const candidate = await store3.upsertIntakeCandidate({
      campaignId: camp3.id,
      city: "nyc",
      targetAppId: "ntwrk",
      desireLane: null,
      sourcePlatform: "luma",
      contactHash: emailHmac,
      statedAge: 28,
      qualityScore: 90,
      scoreBreakdown: {
        specificityEffort: 25,
        proofOfWorkAnchoring: 25,
        reliabilityFollowThrough: 20,
        bilateralValueFit: 20,
        disqualifiers: [],
      },
      valueDelivered: true,
      explicitPositiveSignal: true,
      inviteAttempts: 0,
      status: "qualified",
    });
    await store3.upsertHuman({
      role: "creator",
      displayLabel: "Late Linked Person",
      handleOrEmailHmac: emailHmac,
      contactEmail: email,
      phoneE164: phone,
      channel: "email",
      city: "nyc",
      lowestAge: 28,
    });
    const intake3 = createIntakeBridge({ store: store3, bridge, clock, env });
    const promoted = await intake3.promoteCandidate(candidate.id, {
      valueDelivered: true,
      explicitPositiveSignal: true,
    });
    expect(promoted.allowed).toBe(false);
  });

  test("replied outreach never adds a link click to the campaign funnel", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const campaign = await store.createCampaign({ slug: "reply-only", name: "Reply only", appId: "ntwrk" });
    const analytics = new MarketingAnalyticsRuntime({ store, clock });
    try {
      await store.recordAttributionEvent({ campaignId: campaign.id, appId: "ntwrk", eventKind: "outreach_replied" });
      const clicks = async () => (await analytics.getFunnel()).steps.find(step => step.stage === "link_click")?.count;
      expect(await clicks()).toBe(0);
      await store.recordAttributionEvent({ campaignId: campaign.id, appId: "ntwrk", eventKind: "link_click" });
      analytics.invalidateCache();
      expect(await clicks()).toBe(1);
    } finally {
      await analytics.shutdown();
    }
  });

  test("manual Gmail recovers a sent receipt without repeating the browser action", async () => {
    const clock = new SimClock(START_MS);
    let failClaim = true;
    let failFinish = true;
    const store = new class extends MemoryMarketingStore {
      override async createOutreachMessage(...args: Parameters<MemoryMarketingStore["createOutreachMessage"]>) {
        if (failClaim) { failClaim = false; throw new Error("unavailable before dispatch"); }
        return super.createOutreachMessage(...args);
      }
      override async finishGmailDraft(...args: Parameters<MemoryMarketingStore["finishGmailDraft"]>) {
        if (failFinish) { failFinish = false; throw new Error("unavailable after dispatch"); }
        return super.finishGmailDraft(...args);
      }
    }({ clock, hashKey: MARKETING_HASH_KEY });
    const campaign = await store.createCampaign({ slug: "manual", name: "Gmail", appId: "ntwrk" });
    const agent = await store.upsertAgent({ personaId: "operator", displayName: "Test", appId: "ntwrk",
      provider: "surplus", authMode: "api", sessionRef: "test", dailyTurnCap: 5, turnsUsedToday: 0, status: "idle" });
    const env = { NODE_ENV: "test", PLATFORM_HASH_KEY: MARKETING_HASH_KEY, MARKETING_GMAIL_ACCOUNT: "operator@thenetwork.test",
      MARKETING_GMAIL_SEND_ENABLED: "1", MARKETING_LIVE_SEND: "1", MARKETING_GMAIL_DRIVER: "playwright_cdp" };
    let calls = 0;
    const start = () => createMarketingServer({
      store, clock, port: 0, hostname: "127.0.0.1", env, token: "local-only-test-send-token-2026",
      gmailAdapter: new GmailLocalAdapter({ env, clock, store, driver: {
        kind: "playwright_cdp", detectDebugEndpoint: async () => "http://127.0.0.1:9222",
        run: async () => { calls++; return { status: "sent", cdpConnected: true,
          activeAccount: env.MARKETING_GMAIL_ACCOUNT, threadId: "local-accepted" }; },
      } }),
    });
    let server = await start();
    const send = () => fetch(`${server.url}/api/gmail/send`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify({ campaignId: campaign.id, agentId: agent.id, to: "alice@partner.nyc",
        subject: "Hello Alice", text: "Wanted to share our SoHo event schedule for Thursday.", isCommercial: false }),
    });
    try {
      expect((await send()).ok).toBe(false);
      expect(calls).toBe(0);
      expect((await send()).ok).toBe(false);
      expect(calls).toBe(1);
      await server.stop();
      server = await start();
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
      expect(calls).toBe(1);
      const rows = await store.listOutreachMessages({ campaignId: campaign.id });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "sent", externalRef: "gmail:thread:local-accepted" });
      const contact = await store.getHuman(rows[0]!.humanId);
      expect(contact?.dailySendsToday).toBe(1);
      expect(await store.getContactTouchpointStats(contact!.handleOrEmailHmac, clock.now())).toMatchObject({ opTouchesToday: 1 });
    } finally {
      await server.stop();
    }
  });

  test("incomplete TikTok publication stays in QA and resumes the original receipt", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const campaign = await store.createCampaign({ slug: "clips", name: "Clips", appId: "ntwrk" });
    const asset = await store.createVideoAsset({ campaignId: campaign.id, title: "NYC Coffee Tables", platform: "tiktok",
      hook: "Small local tables #Ad", script: "Meet adults over coffee in SoHo via ntwrk.party #Ad", ftcDisclosed: true, stage: "qa" });
    const env = { NODE_ENV: "test", PLATFORM_HASH_KEY: MARKETING_HASH_KEY, TIKTOK_ACCESS_TOKEN: "local-only", MARKETING_LIVE_SEND: "1" };
    const calls: unknown[] = [];
    const socialAdapters = new SocialAdapterRegistry({ clock, env, fetchFn: async (input, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ data: String(input).includes("/init")
        ? { publish_id: "matching-post" }
        : { status: calls.length < 3 ? "PROCESSING_DOWNLOAD" : "PUBLISH_COMPLETE" }, error: { code: "ok" } });
    } });
    const server = await createMarketingServer({ store, clock, env, socialAdapters, port: 0, token: "local-tiktok-receipt-2026" });
    try {
      const publish = () => fetch(`${server.url}/api/videos/${asset.id}/stage`, {
        method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ stage: "published", qaApproved: true, personaId: "operator" }),
      });
      expect((await publish()).status).toBe(400);
      expect(calls).toHaveLength(0);
      const videoUrl = "https://cdn.example/table.mp4";
      await store.updateVideoAsset(asset.id, { videoUrl });
      expect((await publish()).status).toBe(202);
      expect((await store.getVideoAsset(asset.id))?.stage).toBe("qa");
      expect((await publish()).status).toBe(200);
      expect((await store.getVideoAsset(asset.id))?.stage).toBe("published");
      expect(calls).toMatchObject([{ source_info: { video_url: videoUrl } }, { publish_id: "matching-post" }, { publish_id: "matching-post" }]);
    } finally {
      await server.stop();
    }
  });

  test("marketing archive keeps unrelated network traces out of an operator listing", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const analytics = new MarketingAnalyticsRuntime({ store, clock, env: { NODE_ENV: "test" } });
    try {
      for (const app of ["slop", "marketing"] as const) {
        analytics.trajectoryWriter!.record({ schemaVersion: 1, traceId: app, spanId: app, app, name: "fixture", kind: "llm",
          startedAt: clock.now(), durationMs: 1, status: "ok" });
      }
      expect((await analytics.listTrajectories({ appId: "slop" })).traces.map(t => t.appId)).toEqual(["marketing"]);
      expect(await analytics.readTrace("slop", true)).toMatchObject({ manifest: null, spans: [] });
    } finally {
      await analytics.shutdown();
    }
  });

  test("funnel requires a proposal receipt and a verified signup 30 days before retained activity", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const campaign = await store.createCampaign({ slug: "lifecycle", name: "Lifecycle", appId: "all" });
    const analytics = new MarketingAnalyticsRuntime({ store, clock });
    const event = (eventKind: Parameters<typeof store.recordAttributionEvent>[0]["eventKind"], appId: "ntwrk" | "friends" = "ntwrk") =>
      store.recordAttributionEvent({ campaignId: campaign.id, appId, eventKind, metadata: { actorKey: "shared" } });
    const counts = async () => {
      analytics.invalidateCache();
      return Object.fromEntries((await analytics.getFunnel()).steps.map(step => [step.stage, step.count]));
    };
    try {
      await event("signup_verified_adult");
      clock.advance(7 * 86_400_000);
      for (const kind of ["first_match_accepted", "t3_match_verified", "intro_or_hire_unlocked", "second_meetup_retained", "video_view"] as const) {
        await event(kind);
      }
      expect(await counts()).toMatchObject({ first_proposal: 0, retained_d30: 0, site_visit: 0 });
      await event("first_proposal_received");
      clock.advance(23 * 86_400_000);
      await event("second_meetup_retained", "friends");
      expect(await counts()).toMatchObject({ first_proposal: 1, retained_d30: 0 });
      await event("second_meetup_retained");
      clock.advance(60_000);
      for (let i = 0; i < 1_001; i++) {
        await store.recordAttributionEvent({ campaignId: campaign.id, appId: "friends", eventKind: "video_view" });
      }
      expect(await counts()).toMatchObject({ first_proposal: 1, retained_d30: 1 });
    } finally {
      await analytics.shutdown();
    }
  });

  test("#5: supply/demand k-anonymity excludes minors via supplyDemandCellReportable and returns kFloor", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const camp = await store.createCampaign({
      slug: "sd-nyc",
      name: "SD NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    for (let i = 0; i < 6; i++) {
      await store.upsertHuman({
        role: "vip",
        displayLabel: `Adult ${i}`,
        handleOrEmailHmac: `adult-hmac-${i}`,
        channel: "email",
        city: "nyc",
        lowestAge: 25,
      });
      await store.createVipProspect({
        campaignId: camp.id,
        name: `Vip ${i}`,
        city: "nyc",
        desireLane: "ntwrk",
        archetype: "founder",
        publicSource: "seed",
        status: "discovered",
      });
    }
    const analytics = new MarketingAnalyticsRuntime({ store, clock });
    const adultCells = await analytics.getSupplyDemandCells(undefined, "nyc");
    const ntwrkAdultCell = adultCells.find((c) => c.city === "nyc" && c.lane === "ntwrk");
    expect(ntwrkAdultCell).toEqual({
      city: "nyc",
      lane: "ntwrk",
      supply: 6,
      demand: 6,
      suppressed: false,
    });

    await store.upsertHuman({
      role: "vip",
      displayLabel: "Minor User",
      handleOrEmailHmac: "minor-hmac-1",
      channel: "email",
      city: "nyc",
      lowestAge: 16,
    });
    const cellsWithMinor = await analytics.getSupplyDemandCells(undefined, "nyc");
    const ntwrkMinorCell = cellsWithMinor.find((c) => c.city === "nyc" && c.lane === "ntwrk");
    expect(ntwrkMinorCell).toEqual({
      city: "nyc",
      lane: "ntwrk",
      supply: null,
      demand: null,
      suppressed: true,
    });

    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
      env: { NODE_ENV: "test", MARKETING_ENV: "dev", MARKETING_HASH_KEY },
    });
    try {
      const res = await fetch(`${server.url}/api/analytics/supply-demand?city=nyc`, {
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ kFloor: 5, kMin: 5 });
    } finally {
      await server.stop();
    }
  });

  test("#6: POST /api/bounties rejects ftcDisclosureRequired=false and adultOnly=false", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const camp = await store.createCampaign({
      slug: "bounty-nyc",
      name: "Bounty NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
      env: { NODE_ENV: "test", MARKETING_ENV: "dev", MARKETING_HASH_KEY },
    });
    const headers = {
      authorization: `Bearer ${TEST_TOKEN}`,
      "content-type": "application/json",
    };
    try {
      const noFtc = await fetch(`${server.url}/api/bounties`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: camp.id,
          title: "No FTC bounty",
          description: "Drop cards",
          city: "nyc",
          locationHint: "SoHo",
          budgetCents: 2500,
          ftcDisclosureRequired: false,
        }),
      });
      expect(noFtc.status).toBe(400);
      expect(await noFtc.json()).toMatchObject({ code: "FTC_DISCLOSURE_REQUIRED" });

      const noAdult = await fetch(`${server.url}/api/bounties`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: camp.id,
          title: "Minor bounty",
          description: "Drop cards",
          city: "nyc",
          locationHint: "SoHo",
          budgetCents: 2500,
          adultOnly: false,
        }),
      });
      expect(noAdult.status).toBe(400);
      expect(await noAdult.json()).toMatchObject({ code: "ADULT_ONLY_REQUIRED" });
    } finally {
      await server.stop();
    }
  });

  test("#7 & #13: SMTP_RELAY_URL SSRF, redirect:'error' across adapters, TikTok code!==0, and protected sendConversionEvent", async () => {
    const clock = new SimClock(START_MS);
    const paidCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const paidFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      paidCalls.push({ url, redirect: init?.redirect });
      return Promise.resolve(
        new Response(JSON.stringify({ id: "msg_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;

    const smtpSsrfEnv = {
      NODE_ENV: "production",
      MARKETING_LIVE_BILLING: "1",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "u",
      SMTP_PASS: "p",
      SMTP_RELAY_URL: "http://169.254.169.254/latest/meta-data",
    };
    const paidSsrf = new PaidAdapterRegistry({ env: smtpSsrfEnv, fetchFn: paidFetch, clock });
    const ssrfReceipt = await paidSsrf.execute(
      "email",
      {
        to: "member@example.com",
        subject: "Hi",
        text: "Hello",
      },
      {
        preferredProvider: "smtp",
        idempotencyKey: "smtp-ssrf-1",
        spend: {
          tier: 3,
          amountCents: 1,
          perTaskCapCents: 100,
          dailySpentCents: 0,
          dailyCapCents: 1000,
          monthlySpentCents: 0,
          monthlyCapCents: 10_000,
          billingArmed: true,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
      },
    );
    expect(ssrfReceipt.ok).toBe(false);
    expect(paidCalls).toHaveLength(0);

    const smtpGoodEnv = {
      NODE_ENV: "production",
      MARKETING_LIVE_BILLING: "1",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "u",
      SMTP_PASS: "p",
      SMTP_RELAY_URL: "https://relay.example.com/send",
    };
    const paidGood = new PaidAdapterRegistry({ env: smtpGoodEnv, fetchFn: paidFetch, clock });
    const goodReceipt = await paidGood.execute(
      "email",
      {
        to: "member@example.com",
        subject: "Hi",
        text: "Hello",
      },
      {
        preferredProvider: "smtp",
        idempotencyKey: "smtp-good-1",
        spend: {
          tier: 3,
          amountCents: 1,
          perTaskCapCents: 100,
          dailySpentCents: 0,
          dailyCapCents: 1000,
          monthlySpentCents: 0,
          monthlyCapCents: 10_000,
          billingArmed: true,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
      },
    );
    expect(goodReceipt.ok).toBe(true);
    expect(paidCalls[0]?.redirect).toBe("error");

    const socialCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const socialFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      socialCalls.push({ url, redirect: init?.redirect });
      return Promise.resolve(
        new Response(JSON.stringify({ id: "post_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;
    const socialRegistry = new SocialAdapterRegistry({
      env: { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311" },
      clock,
      fetchFn: socialFetch,
    });
    const socialRes = await socialRegistry.dispatch({
      platform: "x",
      text: "Hello NYC",
      idempotencyKey: "social-redir-1",
    });
    expect(socialRes.ok).toBe(true);
    expect(socialCalls.length).toBeGreaterThan(0);
    expect(socialCalls.every((c) => c.redirect === "error")).toBe(true);

    const adCalls: Array<{ url: string; redirect?: RequestRedirect; body: unknown }> = [];
    let tiktokErrorMode = true;
    const adsFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
      adCalls.push({ url, redirect: init?.redirect, body });
      if (tiktokErrorMode) {
        return Promise.resolve(
          new Response(JSON.stringify({ code: 40002, message: "No permission" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ code: 0, message: "OK", data: { campaign_id: "tt_1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;
    const compliance = new MarketingComplianceRuntime({ env: { NODE_ENV: "test" }, clock });
    const adsRegistry = new AdAdapterRegistry({
      env: { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311" },
      clock,
      compliance,
      fetchFn: adsFetch,
    });
    const ttLaunchFail = await adsRegistry.launchCampaign({
      platform: "tiktok_ads",
      campaignName: "TT Fail",
      city: "nyc",
      objective: "TRAFFIC",
      dailyBudgetCents: 2000,
      destinationUrl: "https://ntwrk.party/nyc",
      adCopy: "Hello",
      idempotencyKey: "tt-launch-1",
      spend: {
        tier: 4,
        amountCents: 2000,
        perTaskCapCents: 5000,
        dailySpentCents: 0,
        dailyCapCents: 10_000,
        monthlySpentCents: 0,
        monthlyCapCents: 100_000,
        billingArmed: true,
        lockdown: false,
        useSlopCash: false,
        slopCashEnabled: false,
      },
    });
    expect(ttLaunchFail.ok).toBe(false);
    expect(ttLaunchFail.reason).toContain("40002");

    const ttConvFail = await adsRegistry.sendConversionEvent({
      platform: "tiktok_ads",
      eventName: "signup_verified",
      eventId: "ev_tt_1",
      valueCents: 1500,
      ttclid: "ttclid_abc",
      hashedEmail: "he_1",
      hashedPhone: "hp_1",
      eventSourceUrl: "https://ntwrk.party/nyc",
      eventTimeSec: 1796320800,
    });
    expect(ttConvFail.ok).toBe(false);
    expect(ttConvFail.reason).toContain("40002");

    tiktokErrorMode = false;
    const googleConv = await adsRegistry.sendConversionEvent({
      platform: "google_ads",
      eventName: "signup_verified",
      eventId: "ev_g_1",
      valueCents: 1500,
      gclid: "gclid_xyz",
      hashedEmail: "he_2",
      hashedPhone: "hp_2",
      conversionAction: "customers/act_1/conversionActions/signup",
      eventTimeSec: 1796320800,
      accountId: "act_1",
    });
    expect(googleConv.ok).toBe(true);
    const metaConv = await adsRegistry.sendConversionEvent({
      platform: "meta_ads",
      eventName: "signup_verified",
      eventId: "ev_m_1",
      valueCents: 1500,
      fbclid: "fb.1.12345",
      hashedEmail: "he_3",
      hashedPhone: "hp_3",
      eventSourceUrl: "https://ntwrk.party/nyc",
      eventTimeSec: 1796320800,
    });
    expect(metaConv.ok).toBe(true);
    expect(adCalls.every((c) => c.redirect === "error")).toBe(true);

    const ttPayload = adCalls[1]?.body as { context?: { ad?: { callback?: string }; page?: { url?: string }; user?: { email?: string; phone_number?: string } } };
    expect(ttPayload.context?.ad?.callback).toBe("ttclid_abc");
    expect(ttPayload.context?.page?.url).toBe("https://ntwrk.party/nyc");
    expect(ttPayload.context?.user?.email).toBe("he_1");
    expect(ttPayload.context?.user?.phone_number).toBe("hp_1");

    const googlePayload = adCalls[2]?.body as { conversions?: Array<{ gclid?: string; conversionAction?: string; userIdentifiers?: Array<Record<string, string>> }> };
    expect(googlePayload.conversions?.[0]?.gclid).toBe("gclid_xyz");
    expect(googlePayload.conversions?.[0]?.conversionAction).toBe("customers/act_1/conversionActions/signup");
    expect(googlePayload.conversions?.[0]?.userIdentifiers).toEqual([
      { hashedEmail: "he_2" },
      { hashedPhoneNumber: "hp_2" },
    ]);

    const metaPayload = adCalls[3]?.body as { data?: Array<{ event_time?: number; event_source_url?: string; user_data?: { em?: string[]; ph?: string[]; fbc?: string } }> };
    expect(metaPayload.data?.[0]?.event_time).toBe(1796320800);
    expect(metaPayload.data?.[0]?.event_source_url).toBe("https://ntwrk.party/nyc");
    expect(metaPayload.data?.[0]?.user_data?.fbc).toBe("fb.1.12345");
    expect(metaPayload.data?.[0]?.user_data?.em).toEqual(["he_3"]);
    expect(metaPayload.data?.[0]?.user_data?.ph).toEqual(["hp_3"]);

    const throwingAds = new AdAdapterRegistry({
      env: { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311" },
      clock,
      fetchFn: () => Promise.reject(new Error("socket hang up")),
    });
    const caughtConv = await throwingAds.sendConversionEvent({
      platform: "meta_ads",
      eventName: "signup_verified",
      eventId: "ev_err_1",
      valueCents: 1000,
    });
    expect(caughtConv.ok).toBe(false);
    expect(caughtConv.status).toBe(503);
    expect(caughtConv.reason).toContain("socket hang up");
  });

  test("#14: secondary anti-fraud gate defaults missing phoneLineType to unknown rather than postpaid", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const camp = await store.createCampaign({
      slug: "af-nyc",
      name: "AF NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const human = await store.upsertHuman({
      role: "street_worker",
      displayLabel: "Worker Unknown Line",
      handleOrEmailHmac: "worker-unknown-line",
      channel: "email",
      city: "nyc",
      lowestAge: 26,
    });
    const task = await store.createTask({
      campaignId: camp.id,
      assigneeHumanId: human.id,
      taskKind: "street_fliering",
      title: "Fliering shift",
      briefText: "Distribute fliers in SoHo with disclosure.",
      vendorChannel: "craigslist",
      tier: 3,
      amountCents: 2000,
      payoutRail: "fiat_stripe",
      status: "shift_active",
    });
    const antiFraud = new AntiFraudEngine({ clock });
    let capturedPhoneLineType: string | undefined;
    const origEval = antiFraud.evaluateClaim.bind(antiFraud);
    antiFraud.evaluateClaim = (claimInput) => {
      capturedPhoneLineType = claimInput.phoneLineType;
      return origEval(claimInput);
    };
    const crowdsourcing = new CrowdsourcingEngine({
      store,
      clock,
      antiFraud,
      env: { NODE_ENV: "test", MARKETING_HASH_KEY },
    });
    await crowdsourcing.submitAndEvaluateProof({
      taskId: task.id,
      proofKind: "street_shift",
      evidenceUrl: "https://example.com/proof.jpg",
      ftcDisclosed: true,
      geoTimeValid: true,
      shiftDone: true,
      workerAge: 26,
      authorizePayout: true,
    });
    expect(capturedPhoneLineType).toBe("unknown");
  });

  test("Pass-7 #1: deployed env fails closed without hash/unsubscribe secret (MARKETING_TOKEN cannot bypass) and disables gmail_local", () => {
    const deployedWithOnlyToken = {
      MARKETING_ENV: "production",
      MARKETING_TOKEN: "bearer-token-not-a-hash-secret",
      MARKETING_GMAIL_ACCOUNT: "ops@example.com",
    };
    expect(() => new MarketingComplianceRuntime({ env: deployedWithOnlyToken })).toThrow(
      /PLATFORM_HASH_KEY|MARKETING_CONTACT_HASH_KEY|MARKETING_UNSUBSCRIBE_SECRET/,
    );
    expect(() => keyedContactHash("email", "a@example.com", deployedWithOnlyToken)).toThrow(
      /PLATFORM_HASH_KEY|MARKETING_CONTACT_HASH_KEY|MARKETING_UNSUBSCRIBE_SECRET/,
    );

    const deployedValidEnv = {
      MARKETING_ENV: "production",
      MARKETING_UNSUBSCRIBE_SECRET: "prod-unsub-secret-32bytes-minimum",
      MARKETING_GMAIL_ACCOUNT: "ops@example.com",
    };
    const gmail = new GmailLocalAdapter({ env: deployedValidEnv });
    expect(gmail.isConfigured()).toBe(false);

    const paid = new PaidAdapterRegistry({ env: deployedValidEnv, gmailLocal: gmail });
    const emailStatus = paid.get("email").getStatus(deployedValidEnv);
    expect(emailStatus.providers.find((p) => p.id === "gmail_local")?.configured).toBe(false);
  });

  test("email contact hash treats a domain root dot as the same contact", () => {
    const env = { NODE_ENV: "test", PLATFORM_HASH_KEY };
    expect(keyedContactHash("email", " Person@Example.COM. ", env)).toBe(
      keyedContactHash("email", "person@example.com", env),
    );
  });

  test("Pass-7 #2: social STOP bare vs @handle parity, SocialAdapterRegistry LeakGuard/suppression/Reddit DM & json.errors", async () => {
    const clock = new SimClock(START_MS);
    const env = {
      NODE_ENV: "test",
      PLATFORM_HASH_KEY,
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_ALLOWLIST_HANDLES: "ok_user,alice_nyc",
      REDDIT_ACCESS_TOKEN: "reddit-tok",
      LINKEDIN_ACCESS_TOKEN: "li-tok",
    };
    const store = new MemoryMarketingStore({ clock, hashKey: PLATFORM_HASH_KEY });
    const compliance = new MarketingComplianceRuntime({ clock, env });
    const camp = await store.createCampaign({
      slug: "social-p7",
      name: "Social P7",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 10_000,
      maxTaskCents: 5_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });

    // Suppress bare handle 'alice_nyc' in compliance runtime
    compliance.suppression.suppress({
      kind: "handle",
      value: "alice_nyc",
      scope: "global",
      reason: "social_stop_webhook",
      source: "x",
    });

    // dispatchPlatformTouch with 'x:@alice_nyc' MUST be blocked
    const touchRes = await dispatchPlatformTouch({
      store,
      compliance,
      env,
      clock,
      campaignId: camp.id,
      platform: "x",
      city: "nyc",
      interactionKind: "dm_outbound",
      contactIdentifier: "x:@alice_nyc",
      bodyText: "Hey Alice, quick invite to our 18+ NYC supper club.",
      dryRun: true,
    });
    expect(touchRes.allowed).toBe(false);

    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    const stubFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if (url.includes("/api/compose")) {
        return Promise.resolve(
          new Response(JSON.stringify({ json: { errors: [["RATELIMIT", "slow down"]] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "li_msg_1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;

    const social = new SocialAdapterRegistry({ env, clock, compliance, fetchFn: stubFetch });

    // LeakGuard blocks PII phone leak in social dispatch
    const leakRes = await social.dispatch({
      platform: "reddit",
      recipientHandle: "ok_user",
      isDm: true,
      hasRecordedConsent: true,
      title: "Hello",
      text: "Call me at +1-212-555-0199 right now!",
      idempotencyKey: "soc-leak-1",
    });
    expect(leakRes.ok).toBe(false);
    expect(leakRes.mode).toBe("blocked_policy");
    expect(leakRes.reason).toContain("leak_guard_blocked");

    // Suppressed bare handle blocks '@alice_nyc' DM
    const suppRes = await social.dispatch({
      platform: "x",
      recipientHandle: "@alice_nyc",
      isDm: true,
      hasRecordedConsent: true,
      text: "Hi there!",
      idempotencyKey: "soc-supp-1",
    });
    expect(suppRes.ok).toBe(false);
    expect(suppRes.reason).toBe("contact_suppressed_stop");

    // Reddit DM hits /api/compose and fails when json.errors is non-empty
    const redditDm = await social.dispatch({
      platform: "reddit",
      recipientHandle: "ok_user",
      isDm: true,
      hasRecordedConsent: true,
      title: "NYC Coffee",
      text: "Hello from The Network NYC.",
      idempotencyKey: "soc-reddit-dm-1",
    });
    expect(redditDm.ok).toBe(false);
    expect(redditDm.reason).toContain("RATELIMIT");
    expect(fetchCalls.some((c) => c.url === "https://oauth.reddit.com/api/compose")).toBe(true);

    // LinkedIn DM hits /v2/messages
    const liDm = await social.dispatch({
      platform: "linkedin",
      recipientHandle: "ok_user",
      recipientId: "urn:li:person:123",
      isDm: true,
      hasRecordedConsent: true,
      text: "Hello from The Network NYC.",
      idempotencyKey: "soc-li-dm-1",
    });
    expect(liDm.ok).toBe(true);
    expect(fetchCalls.some((c) => c.url === "https://api.linkedin.com/v2/messages")).toBe(true);
  });

  test("Pass-7 #3: PaidAdapterRegistry EMAIL_DEF LeakGuard/draft guard, concurrent budget cap, BD & VIP real registry integration", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const camp = await store.createCampaign({
      slug: "paid-p7",
      name: "Paid P7",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 1_000,
      maxTaskCents: 1_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const fetchCalls: string[] = [];
    let releaseSlowFetch: (() => void) | undefined;
    const slowBarrier = new Promise<void>((resolve) => {
      releaseSlowFetch = resolve;
    });
    const stubFetch = ((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push(url);
      if (url.includes("resend.com")) {
        return slowBarrier.then(
          () =>
            new Response(JSON.stringify({ id: "re_ok_1" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "ext_ok_1", shortLink: "https://dub.sh/ok1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;

    const env = {
      NODE_ENV: "test",
      MARKETING_LIVE_BILLING: "1",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_ALLOWLIST_EMAILS: "venue@example.com,vip@example.com",
      RESEND_API_KEY: "re_test_key",
      DUB_API_KEY: "dub_test_key",
    };
    const paid = new PaidAdapterRegistry({ env, clock, store, fetchFn: stubFetch });

    // EMAIL_DEF blocks PII leak in live email body
    const leakEmail = await paid.execute(
      "email",
      {
        to: "venue@example.com",
        subject: "Intro",
        text: "Reach my private number +1-212-555-0188",
      },
      {
        campaignId: camp.id,
        idempotencyKey: "em-leak-1",
        spend: spendAuthFromCampaign(camp, 1, { tier: 3 }),
      },
    );
    expect(leakEmail.ok).toBe(false);
    expect(leakEmail.reason).toContain("leak_guard_blocked");
    expect(fetchCalls).toHaveLength(0);

    // EMAIL_DEF mode: "draft" NEVER fires live HTTP
    const draftEmail = await paid.execute(
      "email",
      {
        to: "venue@example.com",
        subject: "Intro",
        text: "Hello from The Network NYC.",
        mode: "draft",
      },
      {
        campaignId: camp.id,
        idempotencyKey: "em-draft-1",
        spend: spendAuthFromCampaign(camp, 1, { tier: 3 }),
      },
    );
    expect(draftEmail.ok).toBe(true);
    expect(draftEmail.externalRef).toContain("draft:email:");
    expect(fetchCalls).toHaveLength(0);

    // Concurrent spend burst cannot exceed dailyCapCents (1000c) while first call is in-flight
    const p1 = paid.execute(
      "email",
      { to: "venue@example.com", subject: "First", text: "Hello from The Network NYC." },
      {
        campaignId: camp.id,
        idempotencyKey: "em-conc-1",
        spend: spendAuthFromCampaign(camp, 700, { tier: 3 }),
      },
    );
    const p2 = paid.execute(
      "email",
      { to: "venue@example.com", subject: "Second", text: "Hello from The Network NYC." },
      {
        campaignId: camp.id,
        idempotencyKey: "em-conc-2",
        spend: spendAuthFromCampaign(camp, 700, { tier: 3 }),
      },
    );
    releaseSlowFetch?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    expect(r2.mode).toBe("blocked_policy");
    expect(r2.reason).toContain("in-flight spend");

    // BD & VIP helpers accept real PaidAdapterRegistry cleanly and respect mode: "draft"
    const deal = await store.createBdDeal({
      campaignId: camp.id,
      venueName: "Mercer Espresso",
      vertical: "ntwrk",
      contactEmail: "venue@example.com",
      stage: "prospect",
      offeredCents: 15_000,
    });
    const shipRes = await prepareBdKitShipment({
      store,
      deal,
      paidAdapters: paid,
      dryRun: true,
      clock,
    });
    expect(shipRes.qrBatch.batchCode).toBeTruthy();

    const bdDraft = await dispatchBdEmail({
      store,
      deal,
      agentId: "agent-bd-p7",
      toEmail: "venue@example.com",
      subject: "Mercer Espresso × The Network NYC",
      body: "Quick partnership note for Mercer Espresso in SoHo.",
      paidAdapters: paid,
      mode: "draft",
      clock,
    });
    expect(bdDraft.ok).toBe(true);
    expect(bdDraft.mode).toBe("draft");

    const vip = await store.createVipProspect({
      campaignId: camp.id,
      name: "Dana Host",
      contactEmail: "vip@example.com",
      archetype: "cultural_salon_host",
      city: "nyc",
      publicSource: "manual",
      status: "discovered",
    });
    const builtInvite = new VipDiscoveryEngine({ clock }).buildAndValidateVipInvite({
      archetypeSlug: "cultural_salon_host",
      city: "nyc",
      firstName: "Dana",
      senderName: "Sloane",
      neighborhood: "SoHo",
      proofOfWork1Line: "your Sunday gallery supper salon in SoHo last week",
    });
    expect(builtInvite.valid).toBe(true);
    const vipDraft = await dispatchVipInvite({
      store,
      prospect: vip,
      agentId: "agent-vip-p7",
      subject: builtInvite.subject,
      body: builtInvite.body,
      paidAdapters: paid,
      mode: "draft",
      clock,
    });
    expect(vipDraft.ok).toBe(true);
    expect(vipDraft.mode).toBe("draft");
  });

  test("Pass-7 #4: crowdsourcing Craigslist/subject LeakGuard/local-gmail scoping, AgentLifecycle lint_video + reservation cleanup, Daemon atomic sweep/hydration/follow-up, DeviceBridge LeakGuard, Discovery redirect error", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const camp = await store.createCampaign({
      slug: "core-p7",
      name: "Core P7",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const agent = await store.upsertAgent({
      personaId: "operator",
      displayName: "Op P7",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
      sessionRef: "api:surplus:p7",
      dailyTurnCap: 50,
      status: "idle",
    });
    const human = await store.upsertHuman({
      id: "hm-p7-core",
      handleOrEmailHmac: "hm-p7-core",
      contactEmail: "clean@example.com",
      displayLabel: "@clean_user",
      channel: "x",
      role: "applicant",
      city: "nyc",
      lowestAge: 29,
    });

    // Crowdsourcing: Craigslist outbound forbidden + subject LeakGuard + local gmail doesn't flip social channel live
    const gmailLocal = new GmailLocalAdapter({
      env: { NODE_ENV: "test", MARKETING_GMAIL_ACCOUNT: "ops@example.com" },
      clock,
    });
    const crowdsourcing = new CrowdsourcingEngine({
      store,
      clock,
      gmailLocal,
      socialAdapters: new SocialAdapterRegistry({ env: { NODE_ENV: "test" }, clock }),
      env: { NODE_ENV: "test", MARKETING_GMAIL_ACCOUNT: "ops@example.com" },
    });
    await expect(
      crowdsourcing.queueOutreach({
        campaignId: camp.id,
        agentId: agent.id,
        humanId: human.id,
        channel: "craigslist",
        bodyText: "Outbound message",
      }),
    ).rejects.toThrow(/Craigslist/i);

    const subjectLeak = await crowdsourcing.queueOutreach({
      campaignId: camp.id,
      agentId: agent.id,
      humanId: human.id,
      channel: "email",
      subject: "Call +1-212-555-0144 today",
      bodyText: "Clean body text",
    });
    expect(subjectLeak.leakCheckPass).toBe(false);

    // Queued social outreach stays dry_run even when MARKETING_GMAIL_ACCOUNT is set (without MARKETING_LIVE_SEND=1)
    await crowdsourcing.queueOutreach({
      campaignId: camp.id,
      agentId: agent.id,
      humanId: human.id,
      channel: "x",
      bodyText: "Hello from NYC",
    });
    const dispatchRes = await crowdsourcing.dispatchPendingOutreach(camp.id);
    expect(dispatchRes.dryRun).toBe(1);
    expect(dispatchRes.sent).toBe(0);

    // AgentLifecycleManager: runAutopilotTick executes lint_video (clean video ok: true) & rejects craigslist draft_outreach
    await store.createTask({
      campaignId: camp.id,
      tier: 1,
      taskKind: "digital_outreach",
      title: "Lint and draft check",
      briefText: "Validate short video script and outreach channel guard.",
      vendorChannel: "internal",
      status: "drafted",
    });
    const actionLifecycle = new AgentLifecycleManager({
      store,
      clock,
      env: { NODE_ENV: "test", MARKETING_HASH_KEY, MARKETING_LIVE_AGENTS: "1" },
      dryRun: false,
      enableDeterministicRouter: false,
      enablePromptCache: false,
      llmClient: {
        chat: () =>
          Promise.resolve(
            `\`\`\`json\n${JSON.stringify({
              actions: [
                {
                  action: "lint_video",
                  script: "#Ad Paid partnership with The Network in NYC — 18+ social gatherings.",
                },
                {
                  action: "draft_outreach",
                  targetHumanId: human.id,
                  channel: "craigslist",
                  body: "Hello from NYC",
                },
              ],
            })}\n\`\`\``,
          ),
      },
    });
    const autoTick = await actionLifecycle.runAutopilotTick(camp.id, { forceIdle: true });
    const lintAction = autoTick.executedActions?.find((a) => a.kind === "lint_video");
    const clAction = autoTick.executedActions?.find((a) => a.kind === "draft_outreach");
    expect(lintAction?.executed).toBe(true);
    expect(lintAction?.details?.ok).toBe(true);
    expect(clAction?.executed).toBe(false);
    expect(clAction?.reason).toContain("craigslist");

    // dispatchTurn throwing inside executor still settles LLM turn reservation (no leaked quota)
    const crashingLifecycle = new AgentLifecycleManager({
      store,
      clock,
      env: { NODE_ENV: "test", MARKETING_HASH_KEY, MARKETING_LIVE_AGENTS: "1" },
      dryRun: false,
      enableDeterministicRouter: false,
      enablePromptCache: false,
      llmClient: {
        chat: () => Promise.reject(new Error("boom_unexpected_executor_crash")),
      },
    });
    const crashRes = await crashingLifecycle.dispatchTurn(agent.id, "Write a short clean invite.", {
      campaignId: camp.id,
      dryRun: false,
    });
    expect(crashRes.ok).toBe(false);
    expect(crashRes.blockedReason).toBe("boom_unexpected_executor_crash");
    const trajectories = await store.listLlmTrajectories({ agentId: agent.id });
    expect(trajectories.some((t) => t.status === "error")).toBe(true);

    // Daemon: transient hydrateRuntimeState failure retries on next tick, and failed onFollowUpDue does NOT suppress retry
    let failHydrateOnce = true;
    let failFollowUpOnce = true;
    const oldClock = new SimClock(START_MS - 10 * 86_400_000);
    const oldStore = new MemoryMarketingStore({ clock: oldClock, hashKey: MARKETING_HASH_KEY });
    const oldCamp = await oldStore.createCampaign({
      slug: "daemon-p7",
      name: "Daemon P7",
      appId: "ntwrk",
      city: "nyc",
      status: "active",
    });
    await oldStore.createBdDeal({
      campaignId: oldCamp.id,
      venueName: "Old Pitched Cafe",
      vertical: "ntwrk",
      stage: "pitched",
    });
    const origGetState = oldStore.getRuntimeState.bind(oldStore);
    let hydrateCalls = 0;
    oldStore.getRuntimeState = <T = Record<string, unknown>>(key: string): Promise<T | null> => {
      hydrateCalls += 1;
      if (failHydrateOnce) {
        failHydrateOnce = false;
        return Promise.reject(new Error("transient_pg_blip"));
      }
      return origGetState<T>(key);
    };
    oldClock.advance(10 * 86_400_000);
    let followUpCalls = 0;
    const daemon = new MarketingAutopilotDaemon({
      store: oldStore,
      clock: oldClock,
      followUpDays: 3,
      onFollowUpDue: () => {
        followUpCalls += 1;
        if (failFollowUpOnce) {
          failFollowUpOnce = false;
          return Promise.reject(new Error("webhook_down"));
        }
        return Promise.resolve();
      },
    });
    const tick1 = await daemon.tickNow();
    expect(tick1.followUpsDue).toHaveLength(0);
    expect(tick1.errors.some((e) => e.includes("transient_pg_blip"))).toBe(true);
    expect(tick1.errors.some((e) => e.includes("webhook_down"))).toBe(true);
    const callsAfterTick1 = hydrateCalls;
    const tick2 = await daemon.tickNow();
    expect(hydrateCalls).toBeGreaterThan(callsAfterTick1);
    expect(tick2.followUpsDue).toHaveLength(1);
    expect(followUpCalls).toBe(2);

    // DeviceBridge: LeakGuard blocks PII in Android text and iOS wda_type
    const bridge = new DeviceBridge({ clock, env: { NODE_ENV: "test", MARKETING_LIVE_DEVICE: "0" } });
    const androidDev = await store.upsertDevice({
      platform: "android",
      serialOrUdid: "adb-leak-1",
      label: "Pixel Leak Test",
      status: "online",
      batteryPct: 90,
      tempC: 30,
    });
    const iosDev = await store.upsertDevice({
      platform: "ios",
      serialOrUdid: "ios-leak-1",
      label: "iPhone Leak Test",
      status: "online",
      batteryPct: 90,
      tempC: 30,
    });
    const androidBlocked = await bridge.executeDeviceAction(
      androidDev,
      { kind: "text", text: "Text me at +1-212-555-0199" },
      { leaseHolder: "agent-1", lockdown: false, targetStopped: false, dryRun: true },
    );
    expect(androidBlocked.ok).toBe(false);
    expect(androidBlocked.status).toBe("blocked_safety");
    expect(androidBlocked.reason).toContain("leak_guard_blocked");

    const iosBlocked = await bridge.executeDeviceAction(
      iosDev,
      { kind: "wda_type", text: "Email secret@private.example.com" },
      { leaseHolder: "agent-1", lockdown: false, targetStopped: false, dryRun: true },
    );
    expect(iosBlocked.ok).toBe(false);
    expect(iosBlocked.status).toBe("blocked_safety");
    expect(iosBlocked.reason).toContain("leak_guard_blocked");

    // Discovery: fetchText passes redirect: "error"
    let capturedRedirect: RequestRedirect | undefined;
    await fetchArxivResearchers({
      city: "nyc",
      clock,
      fetchImpl: (_url, init) => {
        capturedRedirect = init?.redirect;
        return Promise.resolve(
          new Response("<feed xmlns=\"http://www.w3.org/2005/Atom\"></feed>", { status: 200 }),
        );
      },
    });
    expect(capturedRedirect).toBe("error");
  });

  test("enforces operator auth, zero-PII CSV/JSON export allowlist, and circuit breaker reset audit", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 15, 16, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "nyc-export-audit",
      name: "NYC Export Audit",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 10_000,
      maxTaskCents: 2_000,
      status: "active",
    });
    await store.createBdDeal({
      campaignId: camp.id,
      city: "nyc",
      venueName: "Quiet Roasters",
      vertical: "friends",
      contactEmail: "owner@secret-cafe.example",
      businessPhone: "+12125550199",
      offeredCents: 5000,
      notes: "Private phone note 212-555-0199",
    });
    await store.createVipProspect({
      campaignId: camp.id,
      city: "nyc",
      name: "Secret Founder",
      archetype: "founder",
      organization: "Stealth Co",
      publicSource: "conference",
      prestigeScore: 88,
      contactEmail: "founder@stealth.example",
    });
    const human = await store.upsertHuman({
      handleOrEmailHmac: "hmac-export-1",
      contactEmail: "worker@private.example",
      displayLabel: "Private Worker Name",
      channel: "email",
      role: "street_worker",
      city: "nyc",
    });
    const server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: TEST_TOKEN,
    });
    const headers = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": "application/json",
    };
    try {
      const unauthExport = await fetch(`${server.url}/api/export/campaigns?format=json`);
      expect(unauthExport.status).toBe(401);

      const unauthReset = await fetch(`${server.url}/api/compliance/breakers/outreach:nyc/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauthReset.status).toBe(401);

      const badEntity = await fetch(`${server.url}/api/export/not_an_entity?format=json`, { headers });
      expect(badEntity.status).toBe(400);

      const badFormat = await fetch(`${server.url}/api/export/campaigns?format=xml`, { headers });
      expect(badFormat.status).toBe(400);

      const dealsCsv = await fetch(`${server.url}/api/export/deals?format=csv`, { headers });
      expect(dealsCsv.status).toBe(200);
      expect(dealsCsv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(dealsCsv.headers.get("content-disposition")).toContain("attachment;");
      const dealsCsvText = await dealsCsv.text();
      expect(dealsCsvText).toContain("Quiet Roasters");
      expect(dealsCsvText).not.toContain("owner@secret-cafe.example");
      expect(dealsCsvText).not.toContain("2125550199");
      expect(dealsCsvText).not.toContain("212-555-0199");

      const vipsJson = await fetch(`${server.url}/api/export/vips?format=json`, { headers });
      expect(vipsJson.status).toBe(200);
      expect(vipsJson.headers.get("content-type")).toContain("application/json");
      expect(vipsJson.headers.get("content-disposition")).toContain("attachment;");
      const vipsText = await vipsJson.text();
      expect(vipsText).not.toContain("founder@stealth.example");
      expect(vipsText).not.toContain("Secret Founder");

      const humansJson = await fetch(`${server.url}/api/export/humans?format=json`, { headers });
      expect(humansJson.status).toBe(200);
      const humansText = await humansJson.text();
      expect(humansText).toContain(human.id);
      expect(humansText).not.toContain("worker@private.example");
      expect(humansText).not.toContain("Private Worker Name");

      for (const entity of ["campaigns", "attribution", "channels", "experiments", "supply_demand", "funnel", "bounties"]) {
        const res = await fetch(`${server.url}/api/export/${entity}?format=json`, { headers });
        expect(res.status, entity).toBe(200);
      }

      const resetRes = await fetch(`${server.url}/api/compliance/breakers/outreach:nyc/reset`, {
        method: "POST",
        headers,
        body: "{}",
      });
      expect(resetRes.status).toBe(200);
      const resetBody = (await resetRes.json()) as { ok: boolean; scope: string; status: string };
      expect(resetBody.ok).toBe(true);
      expect(resetBody.scope).toBe("outreach:nyc");
      expect(resetBody.status).toBe("closed");

      const auditRows = await store.listOperatorAudit(20);
      expect(auditRows.some((a) => a.action === "breaker_reset" && a.targetId === "outreach:nyc")).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("venue closure sync is idempotent and replaces the stale closure tag", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "closure-sync-nyc",
      name: "Closure Sync NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const deal = await store.createBdDeal({
      campaignId: campaign.id,
      city: "nyc",
      venueName: "Closing Cafe",
      vertical: "ntwrk",
      stage: "live",
      notes: "Owner prefers mornings",
    });
    let signal = { venueId: "v1", city: "nyc", name: "Closing Cafe", status: "suspect_closed", closureReports: 2 };
    const bridge: NetworkCoreBridge = {
      ...makeStoppedBridge("unused"),
      getVenueClosureSignals: () => Promise.resolve([signal]),
    };

    const first = await syncVenueClosuresFromBridge(store, bridge, { city: "nyc", campaignId: campaign.id });
    expect(first.flaggedDealIds).toEqual([deal.id]);
    const afterFirst = await store.getBdDeal(deal.id);
    expect(afterFirst?.notes).toBe("Owner prefers mornings [platform_venue_closure:suspect_closed:2]");

    clock.advance(15 * 60_000);
    const second = await syncVenueClosuresFromBridge(store, bridge, { city: "nyc", campaignId: campaign.id });
    expect(second.flaggedDealIds).toEqual([]);
    const afterSecond = await store.getBdDeal(deal.id);
    expect(afterSecond?.notes).toBe(afterFirst?.notes);
    expect(afterSecond?.updatedAt).toBe(afterFirst?.updatedAt);

    signal = { ...signal, status: "closed_temporary", closureReports: 3 };
    const third = await syncVenueClosuresFromBridge(store, bridge, { city: "nyc", campaignId: campaign.id });
    expect(third.flaggedDealIds).toEqual([deal.id]);
    const afterThird = await store.getBdDeal(deal.id);
    expect(afterThird?.notes).toBe("Owner prefers mornings [platform_venue_closure:closed_temporary:3]");

    // Migration: notes accumulated under the old append-only behaviour carry
    // several tags; a repeat of the current signal must still normalise them
    // to the single current tag instead of skipping forever.
    await store.updateBdDeal(deal.id, {
      notes: "Owner prefers mornings [platform_venue_closure:suspect_closed:2] [platform_venue_closure:closed_temporary:3]",
    });
    signal = { ...signal, status: "suspect_closed", closureReports: 2 };
    const migration = await syncVenueClosuresFromBridge(store, bridge, { city: "nyc", campaignId: campaign.id });
    expect(migration.flaggedDealIds).toEqual([deal.id]);
    const afterMigration = await store.getBdDeal(deal.id);
    expect(afterMigration?.notes).toBe("Owner prefers mornings [platform_venue_closure:suspect_closed:2]");
    const migrationRepeat = await syncVenueClosuresFromBridge(store, bridge, { city: "nyc", campaignId: campaign.id });
    expect(migrationRepeat.flaggedDealIds).toEqual([]);
    expect((await store.getBdDeal(deal.id))?.notes).toBe(afterMigration?.notes);

    signal = { ...signal, status: "closed_permanent", closureReports: 4 };
    const fourth = await syncVenueClosuresFromBridge(store, bridge, { city: "nyc", campaignId: campaign.id });
    expect(fourth.flaggedDealIds).toEqual([deal.id]);
    const afterFourth = await store.getBdDeal(deal.id);
    expect(afterFourth?.stage).toBe("closed_lost");
    expect(afterFourth?.notes).toBe("Owner prefers mornings [platform_venue_closure:closed_permanent:4]");
  });

  test("BD email transport throw marks the outreach failed instead of leaving it queued", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const campaign = await store.createCampaign({
      slug: "bd-throw-nyc",
      name: "BD Throw NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const deal = await store.createBdDeal({
      campaignId: campaign.id,
      city: "nyc",
      venueName: "Throwing Cafe",
      vertical: "ntwrk",
      contactEmail: "owner@throwing-cafe.example",
      stage: "prospect",
    });

    const result = await dispatchBdEmail({
      store,
      deal,
      agentId: "agent-bd-throw",
      subject: "Throwing Cafe x The Network NYC",
      body: "Quick partnership note for Throwing Cafe.",
      clock,
      env: { MARKETING_HASH_KEY },
      gmailLocal: {
        dispatch: () => Promise.reject(new Error("gmail driver exploded")),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("gmail driver exploded");
    expect(result.outreachMessageId).toBeTruthy();
    const outreach = await store.getOutreachMessage(result.outreachMessageId!);
    expect(outreach?.status).toBe("failed");
    const after = await store.getBdDeal(deal.id);
    expect(after?.stage).toBe("prospect");
  });

  test("BD deal creation enforces the same offer bounds as PATCH", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
    const camp = await store.createCampaign({
      slug: "bd-create-bounds",
      name: "BD Create Bounds",
      city: "nyc",
      appId: "ntwrk",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 10_000,
      status: "active",
    });
    const server = await createMarketingServer({ store, clock, port: 0, hostname: "127.0.0.1", token: TEST_TOKEN });
    const headers = { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" };
    try {
      const overCap = await fetch(`${server.url}/api/bd`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: camp.id,
          city: "nyc",
          venueName: "Over Cap Venue",
          vertical: "ntwrk",
          offeredCents: 100_000,
        }),
      });
      expect(overCap.status).toBe(403);
      expect(await overCap.json()).toMatchObject({ code: "BD_OFFER_CAP_EXCEEDED" });

      // Fabricated provenance: claiming live + verified + contract + QR
      // batch at create must not persist those facts; they are earned
      // through the callback / contract / stage endpoints.
      const fabricatedLive = await fetch(`${server.url}/api/bd`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: camp.id,
          city: "nyc",
          venueName: "Fabricated Live Venue",
          vertical: "ntwrk",
          stage: "live",
          phoneCallbackVerified: true,
          contractHash: "a".repeat(64),
          qrBatchId: "qr_fabricated",
          offeredCents: 5_000,
        }),
      });
      expect(fabricatedLive.status).toBe(201);
      const fabricatedDeal = ((await fabricatedLive.json()) as { deal: Record<string, unknown> }).deal;
      expect(fabricatedDeal.stage).toBe("prospect");
      expect(fabricatedDeal.phoneCallbackVerified).toBe(false);
      expect(fabricatedDeal.contractHash ?? null).toBeNull();
      expect(fabricatedDeal.qrBatchId ?? null).toBeNull();

      const persisted = await store.listBdDeals({ campaignId: camp.id });
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.venueName).toBe("Fabricated Live Venue");

      const inBounds = await fetch(`${server.url}/api/bd`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          campaignId: camp.id,
          city: "nyc",
          venueName: "In Bounds Venue",
          vertical: "ntwrk",
          offeredCents: 12_000,
        }),
      });
      expect(inBounds.status).toBe(201);
    } finally {
      await server.stop();
    }
  });

  test("one throwing BD audit dispatch does not block the other due audits in the batch", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "audit-poison-nyc",
      name: "Audit Poison NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const dueIso = new Date(START_MS - 86_400_000).toISOString();
    const poison = await store.createBdDeal({
      campaignId: campaign.id,
      city: "nyc",
      venueName: "Poison Audit Bar",
      vertical: "ntwrk",
      stage: "kit_shipped",
      notes: `kit shipped [audit_due:${dueIso}]`,
    });
    const good = await store.createBdDeal({
      campaignId: campaign.id,
      city: "nyc",
      venueName: "Good Audit Cafe",
      vertical: "ntwrk",
      stage: "kit_shipped",
      notes: `kit shipped [audit_due:${dueIso}]`,
    });
    const adapter = {
      execute: (_tool: "rentahuman", payload: Record<string, unknown>) => {
        const title = typeof payload.title === "string" ? payload.title : "";
        if (title.includes("Poison Audit Bar")) {
          return Promise.reject(new Error("rentahuman exploded"));
        }
        return Promise.resolve({ ok: true, data: { id: "b-good" } });
      },
    };

    const batch = await dispatchDueBdAudits({
      store,
      paidAdapters: adapter,
      clock,
      campaignId: campaign.id,
      dryRun: true,
    });
    expect(batch.checked).toBe(2);
    expect(batch.dispatchedDealIds).toEqual([good.id]);
    expect(batch.failedDealIds).toEqual([poison.id]);
    expect((await store.getBdDeal(good.id))?.notes).toContain("[audit_dispatched:");
    expect((await store.getBdDeal(poison.id))?.notes).not.toContain("[audit_dispatched:");
  });
});
