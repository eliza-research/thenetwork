// spec/marketingDevice.md, "Story: Protect attached phones from battery, thermal, and warm-up abuse"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  createMockGmailClient,
  createTwinFetch,
  startMockServices,
  type MockServicesServer,
} from "../../../packages/mock-services/src/index.ts";
import {
  signStripePayload,
  signSvixPayload,
  signTwilioSignature,
} from "../../../packages/mock-services/src/webhooks.ts";
import { AdAdapterRegistry } from "../src/adapters/ads.ts";
import { ApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import { gmailWarmupDailyCap } from "../src/adapters/gmail-draft.ts";
import { createPaidAdapterRegistry } from "../src/adapters/paid.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { AgentLifecycleManager } from "../src/agent-lifecycle.ts";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";
import { BdPipelineEngine } from "../src/bd-engine.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { DeviceBridge } from "../src/devices/bridge.ts";
import { discoverCityLeads } from "../src/discovery.ts";
import {
  areBrandsCompatible,
  canTransitionGmailDraftStatus,
  deviceLeaseMaxSeconds,
  evaluateBdKitOrLivePolicy,
  isSupplyDemandCellReportable,
  keyedContactHash,
} from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import { canTransitionVideoStage } from "../src/video-factory.ts";

describe("Digital Twins Wire-Contract & Dafny Policy Integration", () => {
  let mockServer: MockServicesServer;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  let clock: SimClock;
  const svixSecret = "whsec_dGVzdC1zdmktc2VjcmV0LWtleS0zMi1ieXRlcw==";
  const webhookSecret = "wire-contract-webhook-secret-32bytes";
  const dubWebhookSecret = "wire-contract-dub-secret-32bytes";

  beforeAll(async () => {
    clock = new SimClock(Date.parse("2026-12-03T16:00:00Z"));
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 77 });
    store = new MemoryMarketingStore({ clock, hashKey: "wire-contract-test-hash-key-32bytes" });
    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "wire-contract-bearer-token",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
        RESEND_WEBHOOK_SECRET: svixSecret,
        MARKETING_WEBHOOK_SECRET: webhookSecret,
        DUB_WEBHOOK_SECRET: dubWebhookSecret,
        PLATFORM_HASH_KEY: "wire-contract-test-hash-key-32bytes",
        MARKETING_UNSUBSCRIBE_SECRET: "wire-contract-unsub-secret-32bytes",
      },
    });
  });

  afterAll(async () => {
    await server.stop();
    await mockServer.stop();
  });

  test("Resend Svix webhook verifies svix-id + svix-timestamp + base64 whsec_ signature and rejects tampering", async () => {
    const rawBody = JSON.stringify({
      type: "email.bounced",
      data: { to: ["bounced-svix@example.com"], email_id: "re_svix_1" },
    });
    const tsSec = Math.floor(clock.now() / 1000);
    const msgId = "msg_svix_test_001";
    const validSig = signSvixPayload(svixSecret, msgId, tsSec, rawBody);

    const badRes = await fetch(`${server.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_wrong_id",
        "svix-timestamp": String(tsSec),
        "svix-signature": validSig,
      },
      body: rawBody,
    });
    expect(badRes.status).toBe(401);

    const multiSigRes = await fetch(`${server.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": msgId,
        "svix-timestamp": String(tsSec),
        "svix-signature": `v1,aW52YWxpZHNpZw== ${validSig}`,
      },
      body: rawBody,
    });
    expect(multiSigRes.status).toBe(200);
    const body = (await multiSigRes.json()) as { ok: boolean; eventType?: string };
    expect(body.ok).toBe(true);
    const bouncedHash = keyedContactHash("email", "bounced-svix@example.com", {
      PLATFORM_HASH_KEY: "wire-contract-test-hash-key-32bytes",
    });
    expect(bouncedHash).toBeTruthy();
    const sup = await store.isContactSuppressed(bouncedHash!);
    expect(sup).not.toBeNull();
  });

  test("Social adapters hit exact Instagram /v21.0/, X /2/dm_conversations, and Discord Bot 2-step DM contracts", async () => {
    const env = { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url };
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const social = new SocialAdapterRegistry({ env, clock, compliance });

    const igMedia = await social.dispatch({
      platform: "instagram",
      accountId: "ig_ntwrk_nyc",
      text: "SoHo Thursday salon recap on ntwrk.party #Ad",
      idempotencyKey: "ig-media-1",
    });
    expect(igMedia.ok).toBe(true);
    expect(igMedia.mode).toBe("mock_http");
    expect(igMedia.status).toBe(200);

    const igDm = await social.dispatch({
      platform: "instagram",
      accountId: "ig_ntwrk_nyc",
      recipientId: "ig_user_42",
      isDm: true,
      hasRecordedConsent: true,
      text: "Hey, thanks for opting in to our SoHo salon details #Ad",
      idempotencyKey: "ig-dm-1",
    });
    expect(igDm.ok).toBe(true);
    expect(igDm.externalRef).toContain("ig_dm");

    const xDm = await social.dispatch({
      platform: "x",
      recipientHandle: "founder_nyc",
      isDm: true,
      hasRecordedConsent: true,
      text: "Thanks for opting in! Here is your NYC invite note #Ad",
      idempotencyKey: "x-dm-1",
    });
    expect(xDm.ok).toBe(true);
    expect(xDm.status).toBe(201);
    expect(xDm.externalRef).toContain("x_dm");

    const discordDm = await social.dispatch({
      platform: "discord",
      recipientId: "9001",
      isDm: true,
      hasRecordedConsent: true,
      text: "Thanks for asking about our NYC salon! #Ad",
      idempotencyKey: "dc-dm-1",
    });
    expect(discordDm.ok).toBe(true);
    expect(discordDm.status).toBe(200);
    expect(discordDm.data?.channel_id).toBe("dm_9001");

    const socialStateRes = await fetch(`${mockServer.url}/_mock/state/social`);
    const socialState = (await socialStateRes.json()) as {
      dms: Array<{ platform: string; toHandle: string }>;
    };
    const socialDms = socialState.dms;
    expect(socialDms.some((d) => d.platform === "instagram" && d.toHandle === "ig_user_42")).toBe(true);
    expect(socialDms.some((d) => d.platform === "x" && d.toHandle === "founder_nyc")).toBe(true);
    expect(socialDms.some((d) => d.platform === "discord" && d.toHandle === "9001")).toBe(true);
  });

  test("Google Ads launches with budgetMicros and uploads CAPI click conversions to :uploadClickConversions", async () => {
    const env = { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url };
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const ads = new AdAdapterRegistry({ env, clock, compliance });

    const launched = await ads.launchCampaign({
      platform: "google_ads",
      accountId: "1234567890",
      campaignName: "NYC Friends Search",
      city: "nyc",
      objective: "CONVERSIONS",
      dailyBudgetCents: 2500,
      destinationUrl: "https://friends.help/nyc",
      adCopy: "Meet real friends in NYC",
      idempotencyKey: "gads-launch-1",
      spend: {
        tier: 3,
        amountCents: 2500,
        perTaskCapCents: 10_000,
        dailySpentCents: 0,
        dailyCapCents: 20_000,
        monthlySpentCents: 0,
        monthlyCapCents: 200_000,
        billingArmed: true,
        lockdown: false,
        useSlopCash: false,
        slopCashEnabled: false,
      },
    });
    expect(launched.ok).toBe(true);
    expect(launched.mode).toBe("mock_http");
    expect(launched.externalRef).toContain("customers/1234567890/campaigns/");

    const conv = await ads.sendConversionEvent({
      platform: "google_ads",
      accountId: "1234567890",
      eventName: "verified_adult_signup",
      valueCents: 858,
      eventId: "conv_gads_1",
      contactHash: "sha256_adult_1",
    });
    expect(conv.ok).toBe(true);
    expect(conv.status).toBe(200);
    const results = (conv.data as { results?: Array<{ status: string }> } | null)?.results ?? [];
    expect(results.length).toBe(1);
    expect(results[0]?.status).toBe("UPLOADED");
  });

  test("Apollo adapter and PaidAdapterRegistry enrichment hit /ops/apollo/v1 Digital Twin", async () => {
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      PLATFORM_HASH_KEY: "wire-contract-test-hash-key-32bytes",
    };
    const apollo = new ApolloEnrichmentAdapter({ store, clock, env });
    const search = await apollo.searchPeople({
      city: "nyc",
      titles: ["Founder", "General Partner"],
      perPage: 5,
    });
    expect(search.ok).toBe(true);
    expect(search.dryRun).toBe(false);
    expect(search.candidates.length).toBeGreaterThan(0);

    const first = search.candidates[0];
    expect(first).toBeDefined();
    if (!first) return;
    const enriched = await apollo.enrichPerson({
      apolloPersonId: first.apolloPersonId,
      firstName: first.firstName,
      lastName: first.lastName,
      domain: first.domain ?? undefined,
      enrichOrg: true,
    });
    expect(enriched.ok).toBe(true);
    expect(enriched.dryRun).toBe(false);
    expect(enriched.person?.verifiedWorkEmail).toBe(true);

    const paid = createPaidAdapterRegistry({ clock, env, store });
    const paidReceipt = await paid.execute(
      "enrichment",
      {
        apolloPersonId: first.apolloPersonId,
        firstName: first.firstName,
        lastName: first.lastName,
        domain: first.domain ?? undefined,
      },
      {
        spend: {
          tier: 3,
          amountCents: 10,
          perTaskCapCents: 500,
          dailySpentCents: 0,
          dailyCapCents: 5000,
          monthlySpentCents: 0,
          monthlyCapCents: 50_000,
          billingArmed: true,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
        idempotencyKey: "paid-apollo-1",
      },
    );
    expect(paidReceipt.ok).toBe(true);
    expect(paidReceipt.mode).toBe("live");
    expect(paidReceipt.externalRef).toContain("apollo:");
  });

  test("AgentLifecycleManager routes Surplus/OpenAI calls to /llm/{surplus,openai}/v1 with failover when MARKETING_MOCK_BASE_URL is configured", async () => {
    const scriptRes1 = await fetch(`${mockServer.url}/_mock/llm/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "surplus",
        status: 503,
        once: true,
        errorBody: { error: { message: "Simulated surplus outage" } },
      }),
    });
    expect(scriptRes1.status).toBe(201);

    const scriptRes2 = await fetch(`${mockServer.url}/_mock/llm/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        content: "Mock OpenAI failover copy ready for NYC friends.help salon.",
        once: true,
      }),
    });
    expect(scriptRes2.status).toBe(201);

    const localStore = new MemoryMarketingStore({ clock, hashKey: "wire-contract-test-hash-key-32bytes" });
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      MARKETING_MOCK_LLM: "1",
      MARKETING_LIVE_AGENTS: "1",
    };
    const manager = new AgentLifecycleManager({
      store: localStore,
      clock,
      env,
      dryRun: false,
      enableDeterministicRouter: false,
      enablePromptCache: false,
    });
    const agent = await localStore.upsertAgent({
      personaId: "operator",
      appId: "ntwrk",
      displayName: "The Operator",
      provider: "surplus",
      failoverProvider: "claude",
      authMode: "api",
      sessionRef: "api:surplus:operator",
    });

    const turn = await manager.dispatchTurn(
      agent.id,
      "Draft a concise two-sentence NYC founder dinner invitation for ntwrk.party.",
      { allowFailover: true, skipCache: true },
    );
    expect(turn.ok).toBe(true);
    expect(turn.providerUsed).toBe("surplus");
    expect(turn.outputText).toContain("Mock OpenAI failover copy");

    await fetch(`${mockServer.url}/_mock/llm/script`, { method: "DELETE" });
  });

  test("Dafny-proved Story 6, Story 7, and Device lease rules enforce safety invariants end-to-end", async () => {
    expect(gmailWarmupDailyCap(1)).toBe(5);
    expect(gmailWarmupDailyCap(5)).toBe(15);
    expect(gmailWarmupDailyCap(10)).toBe(30);
    expect(gmailWarmupDailyCap(20)).toBe(50);
    expect(gmailWarmupDailyCap(20, 12)).toBe(12);
    expect(gmailWarmupDailyCap(20, 999)).toBe(50);

    expect(canTransitionGmailDraftStatus("gmail_pending", "gmail_opening")).toBe(true);
    expect(canTransitionGmailDraftStatus("gmail_pending", "sent")).toBe(false);
    expect(canTransitionGmailDraftStatus("gmail_review", "sent", { operatorConfirmedSend: true })).toBe(true);
    expect(canTransitionGmailDraftStatus("gmail_review", "sent", { operatorConfirmedSend: false })).toBe(false);

    expect(areBrandsCompatible("slop", "peon")).toBe(false);
    expect(areBrandsCompatible("peon", "slop")).toBe(false);
    expect(areBrandsCompatible("ntwrk", "friends")).toBe(true);

    expect(canTransitionVideoStage("script", "voice_render", { safetyLintPass: false, qaApproved: false }).allowed).toBe(false);
    expect(canTransitionVideoStage("qa", "published", { safetyLintPass: true, qaApproved: false }).allowed).toBe(false);
    expect(canTransitionVideoStage("qa", "published", { safetyLintPass: true, qaApproved: true }).allowed).toBe(true);
    expect(canTransitionVideoStage("killed", "script", { safetyLintPass: true, qaApproved: true }).allowed).toBe(false);

    expect(
      evaluateBdKitOrLivePolicy({
        offeredCents: 15_000,
        maxVenueCents: 50_000,
        dtmfCallbackVerified: false,
        contractSigned: true,
        contactSafe: true,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateBdKitOrLivePolicy({
        offeredCents: 15_000,
        maxVenueCents: 50_000,
        dtmfCallbackVerified: true,
        contractSigned: true,
        contactSafe: true,
      }).allowed,
    ).toBe(true);

    const bdEngine = new BdPipelineEngine({ clock });
    const nowIso = new Date(clock.now()).toISOString();
    const baseDeal = {
      id: "bd-dafny-1",
      campaignId: "camp-1",
      venueName: "Cafe SoHo",
      vertical: "ntwrk" as const,
      city: "nyc",
      neighborhood: "SoHo",
      contactName: "Maya Lin",
      contactEmail: "maya@cafesoho.example",
      businessPhone: "+12125550199",
      offeredCents: 20_000,
      stage: "contracted" as const,
      phoneCallbackVerified: false,
      contractHash: "abcdef0123456789abcdef0123456789",
      qrBatchId: "qr-1",
      notes: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    expect(bdEngine.transitionStage(baseDeal, "kit_shipped").allowed).toBe(false);

    expect(isSupplyDemandCellReportable(4, false)).toBe(false);
    expect(isSupplyDemandCellReportable(5, true)).toBe(false);
    expect(isSupplyDemandCellReportable(5, false)).toBe(true);

    const localStore = new MemoryMarketingStore({ clock });
    const voipDevice = await localStore.upsertDevice({
      label: "VoIP Phone",
      platform: "android",
      serialOrUdid: "ser-voip-1",
      simCarrier: "Twilio VoIP",
      batteryPct: 60,
      tempC: 30,
      warmupDay: 10,
      status: "online",
    });
    await expect(localStore.acquireDeviceLease(voipDevice.id, "chadwick", 120_000)).rejects.toThrow(
      /voip_sim_carrier_blocked/i,
    );

    const healthyDevice = await localStore.upsertDevice({
      label: "AT&T Pixel",
      platform: "android",
      serialOrUdid: "ser-att-1",
      simCarrier: "AT&T",
      batteryPct: 60,
      tempC: 30,
      warmupDay: 10,
      status: "online",
    });
    const leased = await localStore.acquireDeviceLease(healthyDevice.id, "chadwick", 600_000);
    const ttlMs = Date.parse(leased.leaseExpiresAt!) - clock.now();
    expect(ttlMs).toBeLessThanOrEqual(deviceLeaseMaxSeconds * 1_000);
  });

  test("Twilio SMS, Lookup, Voice/DTMF, Blooio, and Local Gmail control-plane twins operate end-to-end", async () => {
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      MARKETING_LIVE_BILLING: "1",
      TWILIO_ACCOUNT_SID: "AC_WIRE_01",
      TWILIO_AUTH_TOKEN: "tw_wire_tok",
      TWILIO_FROM_NUMBER: "+12125550100",
      BLOOIO_API_KEY: "blooio_wire_key",
      BLOOIO_FROM_NUMBER: "+12125550101",
    };
    const paid = createPaidAdapterRegistry({ clock, env, store });
    const spend = {
      tier: 3 as const,
      amountCents: 10,
      perTaskCapCents: 500,
      dailySpentCents: 0,
      dailyCapCents: 5000,
      monthlySpentCents: 0,
      monthlyCapCents: 50_000,
      billingArmed: true,
      lockdown: false,
      useSlopCash: false,
      slopCashEnabled: false,
    };

    const smsRes = await paid.execute(
      "sms_voice",
      { action: "sms", toE164: "+12125550155", body: "Confirmed 7pm SoHo table. Reply STOP to opt out.", optedIn: true },
      { spend, idempotencyKey: "wire-tw-sms-1", preferredProvider: "twilio" },
    );
    expect(smsRes.ok).toBe(true);

    const lookupRes = await paid.execute(
      "sms_voice",
      { action: "lookup", toE164: "+12125550155", optedIn: false },
      { spend, idempotencyKey: "wire-tw-lookup-1", preferredProvider: "twilio" },
    );
    expect(lookupRes.ok).toBe(true);

    const voiceRes = await paid.execute(
      "sms_voice",
      { action: "voice", toE164: "+12125550155", body: "Press 1 to verify venue partnership.", optedIn: true },
      { spend, idempotencyKey: "wire-tw-voice-1", preferredProvider: "twilio" },
    );
    expect(voiceRes.ok).toBe(true);

    const dtmfRes = await fetch(`${mockServer.url}/_mock/twilio/dtmf`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callSid: voiceRes.externalRef ?? undefined, digits: "1", authToken: "tw_wire_tok" }),
    });
    expect(dtmfRes.status).toBe(200);
    const dtmfBody = (await dtmfRes.json()) as { ok: boolean; digits: string };
    expect(dtmfBody.ok).toBe(true);
    expect(dtmfBody.digits).toBe("1");

    const blooioRes = await paid.execute(
      "sms_voice",
      { action: "sms", toE164: "+12125550156", body: "Checking in on your RSVP for Thursday.", optedIn: true },
      { spend, idempotencyKey: "wire-blooio-1", preferredProvider: "blooio" },
    );
    expect(blooioRes.ok).toBe(true);
    expect(mockServer.traffic.query({ service: "blooio" }).length).toBeGreaterThanOrEqual(1);

    const gmail = createMockGmailClient(mockServer);
    await gmail.configure({
      accountsBySlot: { "0": "personal@example.test", "1": "ops@example.test" },
      clearSent: true,
      clearRows: true,
    });
    await gmail.inject({ kind: "reply", fromEmail: "venue@soho.example", subject: "Re: Intro", snippet: "See you Thursday" });
    const htmlRes = await fetch(gmail.slotUrl(1, "#inbox"));
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("ops@example.test");
  });

  test("AgentMail, SMTP, Stripe Connect idempotency/webhooks, and Dub shortlink click webhook twins operate end-to-end", async () => {
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      MARKETING_LIVE_BILLING: "1",
      AGENTMAIL_API_KEY: "am_wire_key",
      AGENTMAIL_INBOX_ID: "ops-inbox",
      SMTP_HOST: "127.0.0.1",
      STRIPE_SECRET_KEY: "sk_test_wire",
      DUB_API_KEY: "dub_wire_key",
    };
    const paid = createPaidAdapterRegistry({ clock, env, store });
    const spend = (amountCents: number) => ({
      tier: 4 as const,
      amountCents,
      perTaskCapCents: 25_000,
      dailySpentCents: 0,
      dailyCapCents: 50_000,
      monthlySpentCents: 0,
      monthlyCapCents: 200_000,
      billingArmed: true,
      lockdown: false,
      useSlopCash: false,
      slopCashEnabled: false,
    });

    const amRes = await paid.execute(
      "email",
      { to: "venue@example.test", subject: "AgentMail check", text: "Hello from AgentMail twin." },
      { spend: spend(1), idempotencyKey: "wire-am-1", preferredProvider: "agentmail" },
    );
    expect(amRes.ok).toBe(true);

    const smtpRes = await paid.execute(
      "email",
      { to: "ops@example.test", subject: "SMTP check", text: "Hello from SMTP twin." },
      { spend: spend(1), idempotencyKey: "wire-smtp-1", preferredProvider: "smtp" },
    );
    expect(smtpRes.ok).toBe(true);

    const stripeRes = await paid.execute(
      "payouts",
      {
        rail: "stripe_connect",
        recipientId: "acct_wire_01",
        recipientName: "Jordan Creator",
        amountCents: 5_000,
        memo: "Verified creator shoot",
      },
      { spend: spend(5_000), idempotencyKey: "wire-stripe-1", preferredProvider: "stripe_connect" },
    );
    expect(stripeRes.ok).toBe(true);
    expect(stripeRes.externalRef).toMatch(/^tr_/);

    const conflictRes = await fetch(`${mockServer.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: "Bearer sk_test_wire",
        "idempotency-key": "wire-stripe-1",
      },
      body: "amount=9999&currency=usd&destination=acct_wire_01",
    });
    expect(conflictRes.status).toBe(400);
    const conflictJson = (await conflictRes.json()) as { error?: { code?: string } };
    expect(conflictJson.error?.code).toBe("idempotency_key_in_use");

    const regDubWh = await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh-dub-wire",
        service: "dub",
        url: `${server.url}/api/webhooks/dub`,
        secret: dubWebhookSecret,
      }),
    });
    expect(regDubWh.status).toBe(201);

    const dubCreate = await paid.execute(
      "qr_links",
      { destinationUrl: "https://friends.help/r/soho?city=nyc", qrBatchCode: "NYC-WIRE-01", tags: ["nyc", "qr"] },
      { spend: spend(1), idempotencyKey: "wire-dub-1" },
    );
    expect(dubCreate.ok).toBe(true);
    const shortLink = dubCreate.externalRef ?? "";
    expect(shortLink).toContain("/go/");
    const clickRes = await fetch(shortLink, { redirect: "manual" });
    expect(clickRes.status).toBe(302);

    const whListRes = await fetch(`${mockServer.url}/_mock/webhooks`);
    const whList = (await whListRes.json()) as { history: Array<{ service: string; status: number }> };
    expect(whList.history.some((h) => h.service === "dub" && h.status === 200)).toBe(true);
  });

  test("ElevenLabs, Printful, 4over, Lob, and RentAHuman MCP twins operate end-to-end", async () => {
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      MARKETING_LIVE_BILLING: "1",
      ELEVENLABS_API_KEY: "el_wire_key",
      PRINTFUL_API_KEY: "pf_wire_key",
      FOUROVER_API_KEY: "fo_wire_key",
      LOB_API_KEY: "lob_wire_key",
      RENTAHUMAN_API_KEY: "rah_wire_key",
    };
    const paid = createPaidAdapterRegistry({ clock, env, store });
    const spend = (amountCents: number) => ({
      tier: 4 as const,
      amountCents,
      perTaskCapCents: 25_000,
      dailySpentCents: 0,
      dailyCapCents: 50_000,
      monthlySpentCents: 0,
      monthlyCapCents: 200_000,
      billingArmed: true,
      lockdown: false,
      useSlopCash: false,
      slopCashEnabled: false,
    });

    const tts = await paid.execute(
      "media_video",
      {
        kind: "voiceover",
        promptOrScript: "Welcome to Thursday coffee in SoHo.",
        durationSec: 15,
        voiceId: "21m00Tcm4TlvDq8ikWAM",
      },
      { spend: spend(50), idempotencyKey: "wire-el-1", preferredProvider: "elevenlabs" },
    );
    expect(tts.ok).toBe(true);

    const pf = await paid.execute(
      "print_fliers",
      {
        productType: "tabletop_cards",
        quantity: 100,
        qrBatchCode: "NYC-PF-1",
        artworkUrl: "https://ops.ntwrk.party/art/nyc-pf-1.pdf",
        destinationAddress: "100 Mercer St, New York, NY 10012",
      },
      { spend: spend(8_000), idempotencyKey: "wire-pf-1", preferredProvider: "printful" },
    );
    expect(pf.ok).toBe(true);

    const fo = await paid.execute(
      "print_fliers",
      {
        productType: "fliers",
        quantity: 100,
        qrBatchCode: "NYC-FO-1",
        artworkUrl: "https://ops.ntwrk.party/art/nyc-fo-1.pdf",
        destinationAddress: "100 Mercer St, New York, NY 10012",
      },
      { spend: spend(2_000), idempotencyKey: "wire-fo-1", preferredProvider: "fourover" },
    );
    expect(fo.ok).toBe(true);

    const lob = await paid.execute(
      "print_fliers",
      {
        productType: "postcards",
        quantity: 25,
        qrBatchCode: "NYC-LOB-1",
        artworkUrl: "https://ops.ntwrk.party/art/nyc-lob-1.pdf",
        destinationAddress: "55 Crosby St, New York, NY 10012",
      },
      { spend: spend(2_500), idempotencyKey: "wire-lob-1", preferredProvider: "lob" },
    );
    expect(lob.ok).toBe(true);

    const rahOk = await paid.execute(
      "rentahuman",
      { city: "nyc", title: "West Village QR Drop", brief: "2h shift", neighborhood: "West Village", shiftHours: 2, budgetCents: 6_000 },
      { spend: spend(6_000), idempotencyKey: "wire-rah-1" },
    );
    expect(rahOk.ok).toBe(true);

    const rahErr = await paid.execute(
      "rentahuman",
      { city: "nyc", title: "West Village [rpc_error]", brief: "2h shift", neighborhood: "West Village", shiftHours: 2, budgetCents: 6_000 },
      { spend: spend(6_000), idempotencyKey: "wire-rah-err-1" },
    );
    expect(rahErr.ok).toBe(false);
    expect(rahErr.reason).toMatch(/refusal|rejected/i);
  });

  test.each(["marketing", "twin"])("Reddit OAuth discovery reads the same first page via %s", async route => {
    const env = { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: route === "marketing" ? mockServer.url : undefined };
    const options = {
      clock,
      fetchImpl: createTwinFetch({ mockBaseUrl: mockServer.url, env, strict: true }),
      includeSources: ["reddit"],
      redditSubreddits: ["nyc"],
      limitPerSource: 2,
    } satisfies Parameters<typeof discoverCityLeads>[0];
    const anonymous = await discoverCityLeads({ ...options, env });
    const signed = await discoverCityLeads({ ...options, env: { ...env, REDDIT_ACCESS_TOKEN: "twin-reddit" } });
    expect(anonymous.errors).toEqual([]);
    expect(anonymous.leads).toHaveLength(2);
    expect(signed.errors).toEqual([]);
    expect(signed.leads).toEqual(anonymous.leads);
  });

  test("Partiful discovery skips unknown links and keeps the event that matches the submitted URL", async () => {
    const known = "https://partiful.com/e/nyc-vinyl-tea-2";
    const unknown = "https://partiful.com/e/unlisted-supper";
    const result = await discoverCityLeads({
      city: "nyc", clock,
      env: { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url },
      includeSources: ["partiful"],
      partifulUrls: [unknown, known],
    });
    expect(result.errors).toEqual([expect.objectContaining({ source: "partiful", url: unknown })]);
    expect(result.leads).toMatchObject([{ source: "partiful", sourceUrl: known, title: "Williamsburg Rooftop Vinyl & Tea Hang" }]);
  });

  test("7-City Discovery twins cover all cities and sources with ChaosEngine 429 resilience", async () => {
    const env = { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url };

    const nyc = await discoverCityLeads({
      city: "nyc",
      clock,
      env,
      limitPerSource: 2,
      includeSources: ["nyc_open_data", "nys_sla", "github", "luma", "eventbrite", "meetup", "partiful", "youtube_rss"],
      youtubeChannelIds: ["UCmockstreet01"],
      partifulUrls: ["https://partiful.com/e/nyc-supper-1"],
    });
    expect(nyc.errors).toEqual([]);
    expect(nyc.sourceCounts.nyc_open_data).toBeGreaterThanOrEqual(1);
    expect(nyc.sourceCounts.nys_sla).toBeGreaterThanOrEqual(1);
    expect(nyc.sourceCounts.github).toBeGreaterThanOrEqual(1);
    expect(nyc.sourceCounts.youtube_rss).toBeGreaterThanOrEqual(1);

    for (const city of ["sf", "la", "chicago", "miami", "austin", "london"]) {
      const res = await discoverCityLeads({
        city,
        clock,
        env,
        limitPerSource: 2,
        includeSources: ["city_open_data", "hn"],
      });
      expect(res.errors).toEqual([]);
      expect(res.leads.length).toBeGreaterThanOrEqual(2);
    }

    mockServer.chaos.upsertRule({
      id: "wire-disc-429",
      service: "discovery",
      pathPattern: "/discovery/github",
      probability: 1,
      enabled: true,
      fault: { kind: "http_error", status: 429, retryAfterSec: 30 },
    });
    try {
      const degraded = await discoverCityLeads({
        city: "nyc",
        clock,
        env,
        limitPerSource: 1,
        includeSources: ["github", "hn"],
      });
      expect(degraded.sourceCounts.hn).toBe(1);
      expect(degraded.errors.some((e) => e.source === "github" && e.message.includes("429"))).toBe(true);
    } finally {
      mockServer.chaos.clear();
    }
  });

  test("Remaining Social twins + inbound STOP webhook and Meta/TikTok/Reddit/X Ad twins operate end-to-end", async () => {
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      TIKTOK_ADS_ACCESS_TOKEN: "tt_ads_wire_tok",
    };
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const social = new SocialAdapterRegistry({ env, clock, compliance });

    for (const platform of ["tiktok", "reddit", "linkedin"] as const) {
      const posted = await social.dispatch({
        platform,
        text: `NYC weekend coffee tables on friends.help (${platform}) #Ad`,
        idempotencyKey: `wire-social-${platform}-1`,
      });
      expect(posted.ok, `${platform}: ${posted.reason}`).toBe(true);
      expect(posted.mode).toBe("mock_http");
    }

    const regSocWh = await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh-social-stop-wire",
        service: "x",
        url: `${server.url}/api/webhooks/social/x`,
        secret: webhookSecret,
      }),
    });
    expect(regSocWh.status).toBe(201);

    const inboundStop = await fetch(`${mockServer.url}/_mock/social/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        platform: "x",
        fromHandle: "optout_x_user",
        text: "STOP please do not message me again",
        kind: "dm",
      }),
    });
    expect(inboundStop.status).toBe(200);
    const stopBody = (await inboundStop.json()) as { ok: boolean; optOutDetected: boolean };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.optOutDetected).toBe(true);

    const handleHash = keyedContactHash("handle", "x:optout_x_user", {
      PLATFORM_HASH_KEY: "wire-contract-test-hash-key-32bytes",
    });
    expect(await store.isContactSuppressed(handleHash!)).not.toBeNull();

    const ads = new AdAdapterRegistry({ env, clock, compliance });
    const adSpend = {
      tier: 3 as const,
      amountCents: 2_500,
      perTaskCapCents: 10_000,
      dailySpentCents: 0,
      dailyCapCents: 50_000,
      monthlySpentCents: 0,
      monthlyCapCents: 200_000,
      billingArmed: true,
      lockdown: false,
      useSlopCash: false,
      slopCashEnabled: false,
    };

    for (const platform of ["meta_ads", "tiktok_ads"] as const) {
      const launched = await ads.launchCampaign({
        platform,
        accountId: "act_wire_100",
        campaignName: `NYC ${platform} Wire`,
        city: "nyc",
        objective: "CONVERSIONS",
        dailyBudgetCents: 2_500,
        destinationUrl: "https://friends.help/nyc",
        adCopy: "Real 18+ NYC coffee circles.",
        idempotencyKey: `wire-ad-launch-${platform}`,
        spend: adSpend,
      });
      expect(launched.ok, `${platform} launch: ${launched.reason}`).toBe(true);
      expect(launched.mode).toBe("mock_http");

      const conv = await ads.sendConversionEvent({
        platform,
        accountId: "act_wire_100",
        eventName: "verified_adult_signup",
        valueCents: 858,
        eventId: `wire-ad-conv-${platform}`,
        contactHash: "sha256_wire_adult",
      });
      expect(conv.ok, `${platform} capi: ${conv.reason}`).toBe(true);
    }

    const redditAdRes = await fetch(`${mockServer.url}/ads/reddit/api/v3/ad_accounts/act_wire_100/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer rd_wire_tok" },
      body: JSON.stringify({ name: "NYC Reddit Ads Wire", objective: "CONVERSIONS", daily_budget_micro: 25_000_000 }),
    });
    expect(redditAdRes.status).toBe(201);

    const xAdRes = await fetch(`${mockServer.url}/ads/x/12/accounts/act_wire_100/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x_wire_tok" },
      body: JSON.stringify({ name: "NYC X Ads Wire", daily_budget_amount_local_micro: 25_000_000 }),
    });
    expect(xAdRes.status).toBe(201);
  });

  test("POST /api/webhooks/twilio verifies X-Twilio-Signature for DTMF callback and inbound SMS STOP", async () => {
    const camp = await store.createCampaign({
      slug: "wire-twilio-wh",
      name: "Twilio Webhook Wire",
      appId: "friends",
      city: "nyc",
      billingArmed: true,
      status: "active",
    });
    const deal = await store.createBdDeal({
      campaignId: camp.id,
      city: "nyc",
      venueName: "Twilio Callback Cafe",
      vertical: "friends",
      businessPhone: "+12125550191",
      stage: "negotiating",
    });
    const cbRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify({ businessPhone: "+12125550191" }),
    });
    expect(cbRes.status).toBe(200);
    const cbBody = (await cbRes.json()) as { expectedPin?: string };
    const pin = cbBody.expectedPin ?? "";
    expect(pin).toMatch(/^\d{4,8}$/);

    const dtmfUrl = `${server.url}/api/webhooks/twilio?dealId=${encodeURIComponent(deal.id)}`;
    const badDtmf = await fetch(dtmfUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "invalid-signature",
      },
      body: new URLSearchParams({ CallSid: "CA_WIRE_01", Digits: pin }).toString(),
    });
    expect(badDtmf.status).toBe(401);

    const dtmfParams = { CallSid: "CA_WIRE_01", Digits: pin };
    const goodDtmfSig = signTwilioSignature(webhookSecret, dtmfUrl, dtmfParams);
    const goodDtmf = await fetch(dtmfUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": goodDtmfSig,
      },
      body: new URLSearchParams(dtmfParams).toString(),
    });
    expect(goodDtmf.status).toBe(200);
    expect(await goodDtmf.json()).toMatchObject({ ok: true, source: "twilio", verified: true, dealId: deal.id });
    expect((await store.getBdDeal(deal.id))?.phoneCallbackVerified).toBe(true);

    const smsTrigger = await fetch(`${mockServer.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "twilio",
        type: "sms.received",
        from: "+12125550192",
        to: "+12125550100",
        body: "STOP",
        callbackUrl: `${server.url}/api/webhooks/twilio`,
        authToken: webhookSecret,
      }),
    });
    expect(smsTrigger.status).toBe(200);
    const phoneHash = keyedContactHash("phone", "+12125550192", {
      PLATFORM_HASH_KEY: "wire-contract-test-hash-key-32bytes",
    });
    expect(await store.isContactSuppressed(phoneHash!)).not.toBeNull();
  });

  test("POST /api/webhooks/stripe verifies Stripe-Signature and reconciles transfer.reversed refunds", async () => {
    const camp = await store.createCampaign({
      slug: "wire-stripe-wh",
      name: "Stripe Reversal Wire",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 50_000,
      maxTaskCents: 20_000,
      billingArmed: true,
      status: "active",
    });
    const paid = createPaidAdapterRegistry({
      clock,
      store,
      env: {
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
        MARKETING_LIVE_BILLING: "1",
        STRIPE_SECRET_KEY: "sk_test_wire_rev",
      },
    });
    const transfer = await paid.execute(
      "payouts",
      {
        rail: "stripe_connect",
        recipientId: "acct_wire_rev_1",
        recipientName: "Wire Worker",
        amountCents: 4_500,
        memo: "Initial payout commit",
      },
      {
        campaignId: camp.id,
        idempotencyKey: "wire-stripe-orig-1",
        spend: {
          tier: 4,
          amountCents: 4_500,
          perTaskCapCents: 20_000,
          dailySpentCents: 0,
          dailyCapCents: 50_000,
          monthlySpentCents: 0,
          monthlyCapCents: 100_000,
          billingArmed: true,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
      },
    );
    expect(transfer.ok, transfer.reason).toBe(true);
    const transferId = transfer.externalRef ?? "tr_wire_rev_1";

    const revPayload = JSON.stringify({
      id: "evt_stripe_rev_1",
      type: "transfer.reversed",
      data: {
        object: {
          id: transferId,
          amount: 4_500,
          amount_reversed: 4_500,
          currency: "usd",
          metadata: { campaignId: camp.id },
        },
      },
    });
    const badStripe = await fetch(`${server.url}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
      body: revPayload,
    });
    expect(badStripe.status).toBe(401);

    const tsSec = Math.floor(clock.now() / 1000);
    const goodSig = signStripePayload(webhookSecret, tsSec, revPayload);
    const goodStripe = await fetch(`${server.url}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": goodSig },
      body: revPayload,
    });
    expect(goodStripe.status).toBe(200);
    expect(await goodStripe.json()).toMatchObject({ ok: true, source: "stripe", eventType: "transfer.reversed" });
    const entries = await store.listBudgetEntries({ campaignId: camp.id });
    expect(entries.some((e) => e.entryType === "refund" && e.amountCents === 4_500)).toBe(true);
  });

  test("Dub v2 nested GET /go/:slug webhook increments QR scans and Luma nested guest.registered records attendance", async () => {
    const camp = await store.createCampaign({
      slug: "wire-dub-luma-wh",
      name: "Dub & Luma Nested Webhooks",
      appId: "friends",
      city: "nyc",
      billingArmed: true,
      status: "active",
    });
    const qrBatch = await store.createQrBatch({
      campaignId: camp.id,
      city: "nyc",
      batchCode: "nyc-dub-v2-01",
      destinationUrl: "https://friends.help/nyc?qr=nyc-dub-v2-01",
    });
    expect(qrBatch.scans).toBe(0);

    await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh-dub-wire",
        service: "dub",
        url: `${server.url}/api/webhooks/dub`,
        secret: dubWebhookSecret,
      }),
    });
    const dubCreate = await fetch(`${mockServer.url}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer dub_wire_tok" },
      body: JSON.stringify({
        url: "https://friends.help/nyc?qr=nyc-dub-v2-01",
        key: "nyc-dub-v2-01",
        domain: "go.friends.help",
      }),
    });
    expect(dubCreate.status).toBe(200);

    const clickRes = await fetch(`${mockServer.url}/go/nyc-dub-v2-01`, { redirect: "manual" });
    expect(clickRes.status).toBe(302);
    const updatedBatches = await store.listQrBatches({ campaignId: camp.id });
    expect(updatedBatches.find((b) => b.id === qrBatch.id)?.scans).toBe(1);

    await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh-luma-nested-wire",
        service: "luma",
        url: `${server.url}/api/webhooks/luma`,
        secret: webhookSecret,
      }),
    });
    const lumaEvt = await fetch(`${mockServer.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "luma",
        type: "guest.registered",
        payload: {
          type: "guest.registered",
          data: {
            api_id: "gst_luma_nested_1",
            event_api_id: "evt_luma_nested_1",
            user_email: "guest-nested@example.test",
            city: "nyc",
          },
        },
      }),
    });
    expect(lumaEvt.status).toBe(200);
    const lumaRes = (await lumaEvt.json()) as { ok: boolean; results: Array<{ status: number }> };
    expect(lumaRes.ok).toBe(true);
    expect(lumaRes.results[0]?.status).toBe(200);
  });

  test("HTTP /api/ads/launch and /api/ads/conversions operate across all 5 ad platforms", async () => {
    const camp = await store.createCampaign({
      slug: "wire-all5-ads",
      name: "All 5 Ad Platforms Wire",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 200_000,
      dailyCapCents: 100_000,
      maxTaskCents: 20_000,
      billingArmed: true,
      status: "active",
    });
    for (const platform of ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"] as const) {
      const launchRes = await fetch(`${server.url}/api/ads/launch`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          campaignId: camp.id,
          platform,
          accountId: `act_${platform}_wire`,
          campaignName: `NYC ${platform} HTTP Wire`,
          city: "nyc",
          objective: "CONVERSIONS",
          dailyBudgetCents: 2_500,
          destinationUrl: "https://ntwrk.party/nyc",
          adCopy: "Real 18+ NYC introductions.",
          idempotencyKey: `http-ads-launch-${platform}`,
        }),
      });
      expect(launchRes.status, `${platform} launch`).toBe(200);
      expect(await launchRes.json(), `${platform} launch body`).toMatchObject({
        receipt: { ok: true, mode: "mock_http", platform },
      });

      const convRes = await fetch(`${server.url}/api/ads/conversions`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          platform,
          accountId: `act_${platform}_wire`,
          eventName: "verified_adult_signup",
          valueCents: 858,
          eventId: `http-ads-conv-${platform}`,
          contactHash: "sha256_wire_http_adult",
        }),
      });
      expect(convRes.status, `${platform} conversion`).toBe(200);
      expect(await convRes.json(), `${platform} conversion body`).toMatchObject({
        receipt: { ok: true, mode: "mock_http", platform },
      });
    }
    const adsStateRes = await fetch(`${mockServer.url}/_mock/state/ads`);
    const adsState = (await adsStateRes.json()) as {
      campaigns: Array<{ platform: string }>;
      conversions: Array<{ platform: string }>;
    };
    for (const platform of ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"]) {
      expect(adsState.campaigns.some((c) => c.platform === platform), `state campaign ${platform}`).toBe(true);
      expect(adsState.conversions.some((c) => c.platform === platform), `state conv ${platform}`).toBe(true);
    }
  });

  test("Instagram 2-step media_publish, TikTok status/fetch, Blooio mock Bearer fallback, GitHub /users/:login, and WDA twin operate end-to-end", async () => {
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      MARKETING_LIVE_BILLING: "1",
      MARKETING_LIVE_DEVICE: "1",
      INSTAGRAM_ACCESS_TOKEN: "ig_wire_tok",
      INSTAGRAM_ACCOUNT_ID: "ig_acct_wire",
      TIKTOK_ACCESS_TOKEN: "tt_wire_tok",
    };
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const social = new SocialAdapterRegistry({ env, clock, compliance });

    const igPost = await social.dispatch({
      platform: "instagram",
      text: "NYC weekend coffee circles #Ad",
      mediaUrl: "https://cdn.example/reel.mp4",
      idempotencyKey: "wire-ig-2step-1",
    });
    expect(igPost.ok, igPost.reason).toBe(true);
    expect(igPost.mode).toBe("mock_http");

    const ttPost = await social.dispatch({
      platform: "tiktok",
      text: "NYC street meetup reel #Ad",
      mediaUrl: "https://cdn.example/reel.mp4",
      idempotencyKey: "wire-tt-2step-1",
    });
    expect(ttPost.ok, ttPost.reason).toBe(true);
    expect(ttPost.mode).toBe("mock_http");

    const trafficRes = await fetch(`${mockServer.url}/_mock/traffic`);
    const trafficBody = (await trafficRes.json()) as { entries: Array<{ path: string; status: number }> };
    expect(trafficBody.entries.some((e) => e.path.endsWith("/media") && e.status === 200)).toBe(true);
    expect(trafficBody.entries.some((e) => e.path.endsWith("/media_publish") && e.status === 200)).toBe(true);
    expect(trafficBody.entries.some((e) => e.path.includes("/video/init") && e.status === 200)).toBe(true);
    expect(trafficBody.entries.some((e) => e.path.includes("/status/fetch") && e.status === 200)).toBe(true);

    const paidNoBlooioKey = createPaidAdapterRegistry({
      clock,
      store,
      env: { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url, MARKETING_LIVE_BILLING: "1" },
    });
    const blooioSms = await paidNoBlooioKey.execute(
      "sms_voice",
      { action: "sms", toE164: "+12125550199", body: "Opt-in meetup reminder. Reply STOP.", optedIn: true },
      {
        preferredProvider: "blooio",
        idempotencyKey: "wire-blooio-fallback-1",
        spend: {
          tier: 3,
          amountCents: 2,
          perTaskCapCents: 10_000,
          dailySpentCents: 0,
          dailyCapCents: 50_000,
          monthlySpentCents: 0,
          monthlyCapCents: 200_000,
          billingArmed: true,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
      },
    );
    expect(blooioSms.ok, blooioSms.reason).toBe(true);

    const ghSearchRes = await fetch(`${mockServer.url}/discovery/github?q=location:nyc`);
    expect(ghSearchRes.status).toBe(200);
    const ghSearch = (await ghSearchRes.json()) as { items?: Array<{ login: string }> };
    const seededLogin = ghSearch.items?.[0]?.login;
    expect(seededLogin).toBeTruthy();
    const ghUserRes = await fetch(`${mockServer.url}/discovery/github/users/${encodeURIComponent(seededLogin!)}`);
    expect(ghUserRes.status).toBe(200);
    const ghUser = (await ghUserRes.json()) as { login: string };
    expect(ghUser.login).toBe(seededLogin);

    const wdaBridge = new DeviceBridge({
      clock,
      wdaBaseUrl: `${mockServer.url}/wda`,
      env: { MARKETING_ENV: "dev", MARKETING_LIVE_DEVICE: "1" },
      exec: () => Promise.resolve({ exitCode: 0, stdout: '{"CurrentCapacity":78,"Temperature":3100}', stderr: "" }),
    });
    const iosDevice = await store.upsertDevice({
      label: "Wire iPhone WDA",
      platform: "ios",
      serialOrUdid: "WIREWDADEVICE01",
      batteryPct: 78,
      tempC: 31,
      warmupDay: 3,
      dailyActionsUsed: 0,
      status: "online",
    });
    const tapOutcome = await wdaBridge.executeDeviceAction(iosDevice, { kind: "wda_tap", x: 120, y: 240 }, {
      leaseHolder: "wire-test",
      lockdown: false,
      targetStopped: false,
      challengeDetected: false,
    });
    expect(tapOutcome.executed, tapOutcome.reason).toBe(true);
    const wdaStateRes = await fetch(`${mockServer.url}/_mock/state/wda`);
    const wdaState = (await wdaStateRes.json()) as { actions: Array<{ kind: string }>; closedSessions: number };
    expect(wdaState.actions.some((a) => a.kind === "tap")).toBe(true);
    expect(wdaState.closedSessions).toBeGreaterThanOrEqual(1);
  });

  test("Public /api/unsubscribe CSP + rate limit, /api/gmail/status/check rate limit, and AIMD + safetyCounters restart persistence", async () => {
    const isolatedStore = new MemoryMarketingStore({ clock, hashKey: "restart-persist-hash-key-32bytes" });
    const isolatedCompliance = new MarketingComplianceRuntime({
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_UNSUBSCRIBE_SECRET: "restart-unsub-secret-32bytes",
      },
      clock,
    });
    const isolatedServer = await createMarketingServer({
      store: isolatedStore,
      clock,
      compliance: isolatedCompliance,
      port: 0,
      hostname: "127.0.0.1",
      token: "restart-bearer-token",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_UNSUBSCRIBE_SECRET: "restart-unsub-secret-32bytes",
      },
    });
    try {
      const token = isolatedCompliance.signUnsubscribeToken("unsub-csp@example.test", "email");
      const firstUnsub = await fetch(`${isolatedServer.url}/api/unsubscribe?token=${encodeURIComponent(token)}`);
      expect(firstUnsub.status).toBe(200);
      expect(firstUnsub.headers.get("content-security-policy")).toContain("default-src 'none'");

      let hitUnsub429 = false;
      for (let i = 0; i < 40; i += 1) {
        const res = await fetch(`${isolatedServer.url}/api/unsubscribe?token=${encodeURIComponent(token)}`);
        if (res.status === 429) {
          hitUnsub429 = true;
          break;
        }
      }
      expect(hitUnsub429).toBe(true);

      let hitGmail429 = false;
      for (let i = 0; i < 10; i += 1) {
        const res = await fetch(`${isolatedServer.url}/api/gmail/status/check`, {
          method: "POST",
          headers: { authorization: `Bearer ${isolatedServer.token}`, "content-type": "application/json" },
          body: "{}",
        });
        if (res.status === 429) {
          hitGmail429 = true;
          break;
        }
      }
      expect(hitGmail429).toBe(true);

      isolatedCompliance.recordHttpOutcome("resend", { ok: false, status: 429, retryAfterHeader: "10" });
      await isolatedCompliance.persistState(isolatedStore);

      const analytics1 = new MarketingAnalyticsRuntime({ store: isolatedStore, clock });
      analytics1.recordSafetyEvent("canary_leak", 2);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      await isolatedServer.stop();
    }

    const hydratedCompliance = new MarketingComplianceRuntime({ env: { NODE_ENV: "test" }, clock });
    const restored = await hydratedCompliance.hydrateFromStore(isolatedStore);
    expect(restored.aimdRestored).toBeGreaterThanOrEqual(1);
    expect(hydratedCompliance.getAimd("resend").snapshot().nextAllowedAtMs).toBeGreaterThan(clock.now());

    const analytics2 = new MarketingAnalyticsRuntime({ store: isolatedStore, clock });
    const hydratedAnalytics = await analytics2.hydrateFromStore();
    expect(hydratedAnalytics.safetyCountersRestored).toBe(true);
    const savedCounters = await isolatedStore.getRuntimeState<{ canaryLeaks?: number }>("analytics:safety_counters");
    expect(savedCounters?.canaryLeaks).toBe(2);
  });

  test("Phase 3B/4 regressions: minor antifraud 403, empty ads fail-closed, invalid Luma startIso 400, tripleFtc proof, and Tremendous signed webhook", async () => {
    const emptyStore = new MemoryMarketingStore({ clock, hashKey: "reg-test-hash-key-32bytes" });
    const emptySrv = await createMarketingServer({
      store: emptyStore,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "reg-empty-token",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
        PLATFORM_HASH_KEY: "reg-test-hash-key-32bytes",
      },
    });
    try {
      const noCampAds = await fetch(`${emptySrv.url}/api/ads/campaigns`, {
        method: "POST",
        headers: { authorization: "Bearer reg-empty-token", "content-type": "application/json" },
        body: JSON.stringify({
          platform: "meta",
          appId: "ntwrk",
          city: "nyc",
          name: "Should fail without campaign",
          dailyBudgetCents: 2000,
          destinationUrl: "https://ntwrk.party/nyc",
        }),
      });
      expect(noCampAds.status).toBe(400);
      const noCampBody = (await noCampAds.json()) as { code?: string };
      expect(noCampBody.code).toBe("NO_CAMPAIGN_AVAILABLE");

      const minorAf = await fetch(`${emptySrv.url}/api/antifraud`, {
        method: "POST",
        headers: { authorization: "Bearer reg-empty-token", "content-type": "application/json" },
        body: JSON.stringify({
          personKey: "minor_person_reg_1",
          amountCents: 500,
          isMinor: true,
        }),
      });
      expect(minorAf.status).toBe(403);
      const minorAfBody = (await minorAf.json()) as { code?: string };
      expect(minorAfBody.code).toBe("UNDERAGE_PARTICIPANT");
      const persistedClaims = await emptyStore.listAntiFraudClaims({});
      expect(persistedClaims.some((c) => c.personKey === "minor_person_reg_1" && c.status === "approved")).toBe(false);

      const badLuma = await fetch(`${emptySrv.url}/api/events/luma`, {
        method: "POST",
        headers: { authorization: "Bearer reg-empty-token", "content-type": "application/json" },
        body: JSON.stringify({
          title: "Bad Date Event",
          city: "nyc",
          startIso: "not-a-date",
        }),
      });
      expect(badLuma.status).toBe(400);
    } finally {
      await emptySrv.stop();
    }

    const camp = await store.createCampaign({
      slug: "reg-ftc-nyc",
      name: "Reg FTC NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const worker = await store.upsertHuman({
      channel: "email",
      handleOrEmailHmac: keyedContactHash("email", "adult-creator-reg@example.com", {
        PLATFORM_HASH_KEY: "wire-contract-test-hash-key-32bytes",
      })!,
      contactEmail: "adult-creator-reg@example.com",
      displayLabel: "Adult Creator",
      role: "creator",
      lowestAge: 26,
    });
    const task = await store.createTask({
      campaignId: camp.id,
      tier: 4,
      taskKind: "creator_video",
      vendorChannel: "rentahuman",
      city: "nyc",
      title: "Creator disclosure test",
      briefText: "Verify tripleFtc structured disclosure",
      amountCents: 2500,
      assigneeHumanId: worker.id,
      assigneeAgeYears: 26,
    });
    const badProofRes = await fetch(`${server.url}/api/proofs`, {
      method: "POST",
      headers: { authorization: "Bearer wire-contract-bearer-token", "content-type": "application/json" },
      body: JSON.stringify({
        taskId: task.id,
        proofKind: "creator_video",
        evidenceUrl: "https://cdn.ntwrk.party/reel/ftc-reg-bad",
        ftcDisclosed: true,
        tripleFtc: {
          nativeCommercialToggle: false,
          visualOverlayAdTag: true,
          spokenDisclosure: true,
          captionOrTranscript: "Sponsored #ad for ntwrk",
        },
        geoTimeValid: true,
        likenessReleaseOk: true,
        shiftDone: true,
        workerAge: 26,
      }),
    });
    expect(badProofRes.status).toBe(400);
    const badProofBody = (await badProofRes.json()) as { approved: boolean; proof: { ftcDisclosed: boolean } };
    expect(badProofBody.approved).toBe(false);
    expect(badProofBody.proof.ftcDisclosed).toBe(false);

    const proofRes = await fetch(`${server.url}/api/proofs`, {
      method: "POST",
      headers: { authorization: "Bearer wire-contract-bearer-token", "content-type": "application/json" },
      body: JSON.stringify({
        taskId: task.id,
        proofKind: "creator_video",
        evidenceUrl: "https://cdn.ntwrk.party/reel/ftc-reg-1",
        ftcDisclosed: true,
        tripleFtc: {
          nativeCommercialToggle: true,
          visualOverlayAdTag: true,
          spokenDisclosure: true,
          captionOrTranscript: "Sponsored #ad for ntwrk",
        },
        geoTimeValid: true,
        likenessReleaseOk: true,
        shiftDone: true,
        workerAge: 26,
      }),
    });
    expect(proofRes.status).toBe(201);
    const proofBody = (await proofRes.json()) as { approved: boolean; proof: { ftcDisclosed: boolean } };
    expect(proofBody.approved).toBe(true);
    expect(proofBody.proof.ftcDisclosed).toBe(true);

    const regWh = await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh_tremendous_reg",
        service: "tremendous",
        url: `${server.url}/api/webhooks/tremendous`,
        secret: webhookSecret,
        events: ["REWARDS.DELIVERY.SUCCEEDED"],
      }),
    });
    expect(regWh.status).toBe(201);

    const orderRes = await fetch(`${mockServer.url}/ops/tremendous/api/v2/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ external_id: "trm_reg_ext_1", reward: { value: { denomination: 25 }, products: ["Q24BD9EZ332JT"] } }),
    });
    expect(orderRes.status).toBe(200);
    const orderData = (await orderRes.json()) as { order: { id: string; rewards?: Array<{ id: string }> } };
    const expectedTargetId = orderData.order.rewards?.[0]?.id ?? orderData.order.id;
    const audits = await store.listOperatorAudit(20);
    expect(
      audits.some(
        (a) =>
          a.action === "tremendous_webhook" &&
          (a.targetId === expectedTargetId || a.targetId === orderData.order.id) &&
          a.actor === "webhook:tremendous",
      ),
    ).toBe(true);
  });

  test("TikTok HTTP 200 non-zero API error code returns HTTP 502 on /api/ads/launch and /api/ads/conversions", async () => {
    const camp = await store.createCampaign({
      slug: "wire-tiktok-502",
      name: "TikTok 502 Regression",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 50_000,
      maxTaskCents: 10_000,
      billingArmed: true,
      status: "active",
    });
    const scriptRes = await fetch(`${mockServer.url}/_mock/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "tiktok_200_nonzero_code",
        service: "tiktok_ads",
        pathPrefix: "/ads/tiktok",
        status: 200,
        body: { code: 40002, message: "Invalid advertiser_id" },
      }),
    });
    expect(scriptRes.status).toBe(201);
    try {
      const launchRes = await fetch(`${server.url}/api/ads/launch`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          campaignId: camp.id,
          platform: "tiktok_ads",
          accountId: "act_tiktok_err",
          campaignName: "NYC TikTok Error Normalization",
          city: "nyc",
          objective: "CONVERSIONS",
          dailyBudgetCents: 2_500,
          destinationUrl: "https://ntwrk.party/nyc",
          adCopy: "Real 18+ NYC introductions.",
          idempotencyKey: "http-ads-launch-tiktok-err",
        }),
      });
      expect(launchRes.status).toBe(502);
      expect(await launchRes.json()).toMatchObject({ receipt: { ok: false, platform: "tiktok_ads" } });

      const convRes = await fetch(`${server.url}/api/ads/conversions`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          platform: "tiktok_ads",
          accountId: "act_tiktok_err",
          eventName: "verified_adult_signup",
          valueCents: 858,
          eventId: "http-ads-conv-tiktok-err",
          contactHash: "sha256_wire_http_tiktok_err",
        }),
      });
      expect(convRes.status).toBe(502);
      expect(await convRes.json()).toMatchObject({ ok: false, receipt: { ok: false, platform: "tiktok_ads" } });
    } finally {
      await fetch(`${mockServer.url}/_mock/script`, { method: "DELETE" });
    }
  });
});
