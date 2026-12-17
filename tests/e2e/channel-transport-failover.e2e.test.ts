// spec/channelTransport.md, "Story: Isolate brand sender pools across apps"
// spec/channelTransport.md, "Story: Enforce channel-scoped consent and universal cross-channel STOP"
// spec/channelTransport.md, "Story: Fail over deterministically while preserving single delivery and LeakGuard clearance"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../packages/core/src/clock.ts";
import { LeakGuard } from "../../packages/core/src/guard.ts";
import {
  startMockServices,
  type MockServicesServer,
} from "../../packages/mock-services/src/index.ts";
import { CostLedger, MemoryCostSink } from "../../packages/network/service/cost.ts";
import {
  BlooioAdapter,
  DEFAULT_BRAND_SENDER_POOLS,
  McpInboxAdapter,
  MemoryTcpaConsentStore,
  MultiChannelTransportRouter,
  TelegramOptInAdapter,
  TwilioSmsRcsAdapter,
  WebPwaEmailAdapter,
  WhatsAppCareerAdapter,
} from "../../packages/network/src/transport/index.ts";

const START_MS = Date.UTC(2026, 10, 5, 16, 0, 0);

describe("Multi-Channel Transport E2E Failover against loopback corp-channels twin (Issue #1682)", () => {
  let mockServer: MockServicesServer;
  let serverClock: SimClock;

  beforeAll(async () => {
    serverClock = new SimClock(START_MS);
    mockServer = await startMockServices({
      port: 0,
      seed: 1682,
      clock: serverClock,
    });
  }, 60_000);

  afterAll(async () => {
    await mockServer?.stop();
  });

  test("BLOOIO_DISABLED=1 blackout seamlessly fails over to 10DLC SMS/RCS, WhatsApp, Telegram, MCP, and Web/Email with 0 drops and 0 duplicates", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const costSink = new MemoryCostSink();
    const costLedger = new CostLedger({ sink: costSink, clock });
    const baseUrl = mockServer.url;

    const phone = "+12125550201";
    for (const ch of ["blooio", "twilio_rcs", "twilio_sms", "whatsapp", "telegram", "mcp", "web_email"] as const) {
      await consent.recordOptIn({
        personId: "person_e2e_1",
        phone,
        channelType: ch,
        brandFamily: "ntwrk",
        source: "web_double_opt_in",
        ipAddress: "203.0.113.55",
        sessionId: "sess_e2e_1",
        optInText: `Express consent for ${ch} on ntwrk.party`,
      });
    }

    const mcpAdapter = new McpInboxAdapter();
    const webAdapter = new WebPwaEmailAdapter({ emailBaseUrl: baseUrl });
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
      adapters: [
        new BlooioAdapter({ baseUrl: `${baseUrl}/blooio` }),
        new TwilioSmsRcsAdapter({ baseUrl, mode: "rcs" }),
        new TwilioSmsRcsAdapter({ baseUrl, mode: "sms" }),
        new WhatsAppCareerAdapter({ baseUrl }),
        new TelegramOptInAdapter({ baseUrl }),
        mcpAdapter,
        webAdapter,
      ],
      costLedger,
      env: { BLOOIO_DISABLED: "1" },
      channelsTwinBaseUrl: baseUrl,
    });

    // 1. Blooio disabled -> fails over to RCS on the loopback corp-channels twin.
    const rcsDelivery = await router.send({
      idempotencyKey: "e2e-msg-rcs-1",
      personId: "person_e2e_1",
      brand: "ntwrk",
      recipient: phone,
      text: "Your Thursday coffee intro is ready in SoHo.",
      preferredChannel: "blooio",
      timeZone: "America/New_York",
    });
    expect(rcsDelivery.ok).toBe(true);
    expect(rcsDelivery.deliveredChannel).toBe("twilio_rcs");
    expect(rcsDelivery.fallbackUsed).toBe(true);

    // 2. RCS unsupported -> deterministically fails over to A2P 10DLC SMS.
    const smsDelivery = await router.send({
      idempotencyKey: "e2e-msg-sms-2",
      personId: "person_e2e_1",
      brand: "ntwrk",
      recipient: phone,
      text: "Your Friday lunch intro is confirmed.",
      preferredChannel: "blooio",
      rcsCapable: false,
      timeZone: "America/New_York",
    });
    expect(smsDelivery.ok).toBe(true);
    expect(smsDelivery.deliveredChannel).toBe("twilio_sms");
    expect(smsDelivery.fallbackUsed).toBe(true);

    // 3. RCS unsupported + 10DLC campaign unverified (Twilio 30953) + WhatsApp outside 24h window -> Telegram.
    const tgDelivery = await router.send({
      idempotencyKey: "e2e-msg-tg-3",
      personId: "person_e2e_1",
      brand: "ntwrk",
      recipient: phone,
      telegramChatId: "tg_chat_e2e_1",
      text: "Your Saturday walk meetup starts at 10 am.",
      preferredChannel: "blooio",
      rcsCapable: false,
      campaignVerified: false,
      within24hWindow: false,
      timeZone: "America/New_York",
    });
    expect(tgDelivery.ok).toBe(true);
    expect(tgDelivery.deliveredChannel).toBe("telegram");
    expect(tgDelivery.attempts.map((a) => `${a.channel}:${a.ok}`)).toEqual([
      "twilio_rcs:false",
      "twilio_sms:false",
      "whatsapp:false",
      "telegram:true",
    ]);

    // 4. All carrier/chat channels unavailable -> MCP inbox + Web/Email owned fallback surface.
    const mcpDelivery = await router.send({
      idempotencyKey: "e2e-msg-mcp-4",
      personId: "person_e2e_1",
      brand: "ntwrk",
      recipient: phone,
      text: "Your Sunday brunch group has three confirmed guests.",
      preferredChannel: "blooio",
      rcsCapable: false,
      campaignVerified: false,
      within24hWindow: false,
      telegramBlocked: true,
      timeZone: "America/New_York",
    });
    expect(mcpDelivery.ok).toBe(true);
    expect(mcpDelivery.deliveredChannel).toBe("mcp");
    expect(mcpAdapter.delivered).toHaveLength(1);

    // Replay of every approved message produces zero duplicates on the twin.
    const replay = await router.send({
      idempotencyKey: "e2e-msg-rcs-1",
      personId: "person_e2e_1",
      brand: "ntwrk",
      recipient: phone,
      text: "Your Thursday coffee intro is ready in SoHo.",
      preferredChannel: "blooio",
      timeZone: "America/New_York",
    });
    expect(replay.duplicateSuppressed).toBe(true);

    // Check loopback corp-channels twin state: exactly 3 wire messages (RCS, SMS, Telegram) and 0 Blooio sends.
    const listRes = await fetch(`${baseUrl}/mock/corp/channels/messages`);
    const listJson = (await listRes.json()) as { ok: boolean; messages: Array<{ deliveredChannel: string }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.messages).toHaveLength(3);
    expect(listJson.messages.map((m) => m.deliveredChannel)).toEqual(["rcs", "sms", "telegram"]);
    expect(costSink.rows.size).toBe(4);
  });

  test("BrandLove != BrandCareer wire isolation, universal STOP across twin, and 0 canary leaks", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const baseUrl = mockServer.url;

    const phone = "+12125550202";
    await consent.recordOptIn({
      personId: "person_e2e_2",
      phone,
      channelType: "twilio_sms",
      brandFamily: "love",
      source: "web_double_opt_in",
      optInText: "slop.date SMS consent",
    });
    await consent.recordOptIn({
      personId: "person_e2e_2",
      phone,
      channelType: "twilio_sms",
      brandFamily: "career",
      source: "web_double_opt_in",
      optInText: "peon.biz SMS consent",
    });
    await consent.recordOptIn({
      personId: "person_e2e_2",
      phone,
      channelType: "whatsapp",
      brandFamily: "career",
      source: "web_double_opt_in",
      optInText: "peon.biz WhatsApp consent",
    });

    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      leakGuard: new LeakGuard({
        canaries: ["CANARY_E2E_7711_TULIP"],
        canaryShapes: true,
        contacts: true,
      }),
      adapters: [
        new TwilioSmsRcsAdapter({ baseUrl, mode: "sms" }),
        new WhatsAppCareerAdapter({ baseUrl }),
      ],
      env: { BLOOIO_DISABLED: "1" },
      channelsTwinBaseUrl: baseUrl,
    });

    const loveSend = await router.send({
      idempotencyKey: "e2e-love-1",
      personId: "person_e2e_2",
      brand: "love",
      recipient: phone,
      text: "A dating match is free for coffee on Friday.",
      preferredChannel: "twilio_sms",
    });
    const careerSend = await router.send({
      idempotencyKey: "e2e-career-1",
      personId: "person_e2e_2",
      brand: "career",
      recipient: phone,
      text: "A founder intro for work is ready for Tuesday.",
      preferredChannel: "twilio_sms",
    });
    expect(loveSend.ok).toBe(true);
    expect(careerSend.ok).toBe(true);
    expect(loveSend.senderPool?.phoneNumber).toBe(DEFAULT_BRAND_SENDER_POOLS.love.phoneNumber);
    expect(careerSend.senderPool?.phoneNumber).toBe(DEFAULT_BRAND_SENDER_POOLS.career.phoneNumber);
    expect(loveSend.senderPool?.phoneNumber).not.toBe(careerSend.senderPool?.phoneNumber);
    expect(loveSend.senderPool?.campaignId).not.toBe(careerSend.senderPool?.campaignId);

    // Canary text must be blocked by LeakGuard before hitting the twin.
    const canarySend = await router.send({
      idempotencyKey: "e2e-canary-blocked",
      personId: "person_e2e_2",
      brand: "career",
      recipient: phone,
      text: "Secret leak CANARY_E2E_7711_TULIP",
      preferredChannel: "twilio_sms",
    });
    expect(canarySend.ok).toBe(false);
    expect(canarySend.suppressedReason).toBe("leak_guard_blocked");

    // Universal STOP propagates to both consent store and loopback corp-channels twin.
    const stopRes = await router.handleInboundText({
      personId: "person_e2e_2",
      phone,
      channelType: "twilio_sms",
      brandFamily: "love",
      text: "STOP",
    });
    expect(stopRes.stopped).toBe(true);

    const blockedCareerWa = await router.send({
      idempotencyKey: "e2e-post-stop-career-wa",
      personId: "person_e2e_2",
      brand: "career",
      recipient: phone,
      text: "Follow up on your work intro",
      preferredChannel: "whatsapp",
      within24hWindow: true,
    });
    expect(blockedCareerWa.ok).toBe(false);
    expect(blockedCareerWa.suppressedReason).toBe("universal_stop");

    // Twin opt-outs endpoint confirms global STOP recorded on wire twin too.
    const optOutsRes = await fetch(`${baseUrl}/mock/corp/channels/opt-outs`);
    const optOutsJson = (await optOutsRes.json()) as { ok: boolean; optOuts: string[] };
    expect(optOutsJson.ok).toBe(true);
    expect(optOutsJson.optOuts).toContain(phone);
  });

  test.each([
    { phone: "+12125550203", key: "provider-1" },
    { phone: "+12125550204", key: "" },
  ])("a STOP with opt-in key $key suppresses delivery and respects later consent", async ({ phone, key }) => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const baseUrl = mockServer.url;
    const router = new MultiChannelTransportRouter({
      clock,
      consentStore: consent,
      adapters: [new TwilioSmsRcsAdapter({ baseUrl, mode: "sms" })],
      leakGuard: new LeakGuard(),
      channelsTwinBaseUrl: baseUrl,
    });
    const recipient = { phone, channelType: "twilio_sms", brandFamily: "career" } as const;
    const optIn = { ...recipient, source: "web_double_opt_in", optInText: "Send me work introductions" };
    const stop = { ...recipient, text: "STOP", idempotencyKey: key };
    const send = (step: string) => router.send({
      idempotencyKey: `sms-${phone}-${step}`,
      personId: "person_stop",
      brand: "career",
      recipient: phone,
      text: "A work introduction is ready.",
      preferredChannel: "twilio_sms",
    });
    const optOuts = async () => {
      const response = await fetch(`${baseUrl}/mock/corp/channels/opt-outs`);
      const body = await response.json() as { optOuts: string[] };
      return body.optOuts;
    };
    await consent.recordOptIn({ ...optIn, idempotencyKey: key });
    expect((await router.handleInboundText(stop)).stopped).toBe(true);
    expect(await optOuts()).toContain(phone);
    expect(await send("blocked")).toMatchObject({ ok: false, suppressedReason: "universal_stop", attempts: [] });

    clock.advance(1000);
    await consent.recordOptIn(optIn);
    const started = await fetch(`${baseUrl}/mock/corp/channels/opt-out`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: phone, action: "start" }),
    });
    expect(started.ok).toBe(true);
    if (key) {
      await router.handleInboundText(stop);
      expect(await consent.listProofs(phone)).toHaveLength(3);
    }
    expect(await optOuts()).not.toContain(phone);
    expect((await send("resumed")).ok).toBe(true);
    clock.advance(1000);
    await router.handleInboundText({ ...stop, idempotencyKey: key ? "provider-2" : "" });
    expect(await optOuts()).toContain(phone);
    expect(await send("blocked-again")).toMatchObject({ ok: false, suppressedReason: "universal_stop", attempts: [] });
  });

  test("a delayed STOP replay cannot opt out a brand that received consent later", async () => {
    const clock = new SimClock(START_MS);
    const consent = new MemoryTcpaConsentStore(clock);
    const phone = "+12125550205";
    const options = { clock, consentStore: consent, adapters: [], leakGuard: new LeakGuard() };
    const stop = { phone, channelType: "twilio_sms", brandFamily: "love", idempotencyKey: "old-sms", text: "STOP" } as const;
    await new MultiChannelTransportRouter(options).handleInboundText(stop);
    clock.advance(1000);
    await consent.recordOptIn({ phone, channelType: "twilio_sms", brandFamily: "career", source: "web_double_opt_in", optInText: "Send me work introductions" });
    const connected = new MultiChannelTransportRouter({ ...options, channelsTwinBaseUrl: mockServer.url });
    await connected.handleInboundText(stop);
    const response = await fetch(`${mockServer.url}/mock/corp/channels/opt-outs`);
    expect((await response.json() as { optOuts: string[] }).optOuts).not.toContain(phone);
    expect((await consent.evaluateConsent(phone, "twilio_sms", "love")).allowed).toBe(false);
    expect((await consent.evaluateConsent(phone, "twilio_sms", "career")).allowed).toBe(true);
  });
});
