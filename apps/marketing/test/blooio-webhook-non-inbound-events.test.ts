import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SIGNATURE_HEADER as BLOOIO_SIGNATURE_HEADER, signBlooioPayload } from "../../../packages/blooio/src/blooio/webhook.ts";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { startMockServices, type MockServicesServer } from "../../../packages/mock-services/src/index.ts";
import { PERSONA_SOCIAL_PLAYBOOKS } from "../src/constants.ts";
import { MockNetworkCoreBridge } from "../src/network-bridge.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const BASE_MS = Date.UTC(2026, 11, 13, 15, 0, 0);
const BLOOIO_SECRET = "test-blooio-webhook-secret-32bytes-min";
const ADMIN_TOKEN = "tok-admin-blooio-wh-32bytes-minimum";
const MARKETING_HASH_KEY = "test-marketing-hash-key-blooio-32bytes";
const PLATFORM_HASH_KEY = "test-platform-hash-key-blooio-32bytes";

describe('spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence" via POST /api/webhooks/blooio', () => {
  let clock: SimClock;
  let mockServer: MockServicesServer;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  let bridge: MockNetworkCoreBridge;
  let env: Record<string, string>;

  beforeAll(async () => {
    clock = new SimClock(BASE_MS);
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 469, clock });
    env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      MARKETING_HASH_KEY,
      PLATFORM_HASH_KEY,
      MARKETING_API_TOKEN: ADMIN_TOKEN,
      BLOOIO_WEBHOOK_SECRET: BLOOIO_SECRET,
      BLOOIO_API_KEY: "mock-blooio-key",
    };
    store = new MemoryMarketingStore({ clock, hashKey: PLATFORM_HASH_KEY });
    bridge = new MockNetworkCoreBridge({ clock, env, mockBaseUrl: mockServer.url });
    server = await createMarketingServer({ store, clock, bridge, port: 0, token: ADMIN_TOKEN, env });
  });

  afterAll(async () => {
    await server?.stop();
    await mockServer?.stop(true);
  });

  async function postBlooio(payload: Record<string, unknown>, secret = BLOOIO_SECRET) {
    const raw = JSON.stringify(payload);
    const tsSec = Math.floor(clock.now() / 1000);
    return fetch(`${server.url}/api/webhooks/blooio`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BLOOIO_SIGNATURE_HEADER]: signBlooioPayload(secret, raw, tsSec),
      },
      body: raw,
    });
  }

  test("typing.stopped does not trigger STOP suppression or cancel queued outreach while inbound STOP still suppresses", async () => {
    const prospectPhone = "+12125550141";
    const prospectKeyedHash = keyedContactHash("phone", prospectPhone, env)!;

    const campaign = await store.createCampaign({
      slug: "nyc-blooio-typing",
      name: "NYC Blooio Typing",
      city: "nyc",
      appId: "friends",
      desireLane: "ideal_friends",
      monthlyBudgetCents: 60_000,
      dailyCapCents: 15_000,
      maxTaskCents: 5_000,
      status: "active",
      billingArmed: true,
    });
    const arm = await store.upsertBanditArm({
      campaignId: campaign.id,
      armKey: "sms_opted_in",
      track: "organic_play",
      label: "Blooio Opted-In SMS",
      status: "active",
    });
    const agent = await store.upsertAgent({
      personaId: "venn",
      displayName: "Venn Blooio",
      appId: "friends",
      provider: "surplus",
      authMode: "api",
      sessionRef: "api:surplus:venn-blooio",
      dailyTurnCap: 50,
      turnsUsedToday: 0,
      status: "idle",
    });
    const human = await store.upsertHuman({
      role: "creator",
      displayLabel: "Typing Prospect",
      handleOrEmailHmac: prospectKeyedHash,
      phoneE164: prospectPhone,
      channel: "sms_opted_in",
      city: "nyc",
      lowestAge: 27,
    });
    const queuedOutreach = await store.createOutreachMessage({
      campaignId: campaign.id,
      agentId: agent.id,
      humanId: human.id,
      channel: "sms_opted_in",
      tier: 1,
      bodySummary: "Follow-up group invite",
      leakCheckPass: true,
      desiredStatus: "queued",
    });

    const badSigRes = await postBlooio(
      {
        id: "evt_blooio_badsig_1",
        type: "message.received",
        api_version: "2026-10-01",
        created_at: BASE_MS,
        data: { message_id: "msg_badsig_1", sender: prospectPhone, text: "STOP" },
      },
      "wrong-blooio-webhook-secret-32b",
    );
    expect(badSigRes.status).toBe(401);

    for (const typingType of ["typing.started", "typing.stopped"] as const) {
      const typingRes = await postBlooio({
        id: `evt_${typingType}_1`,
        type: typingType,
        api_version: "2026-10-01",
        created_at: BASE_MS,
        organization_id: "org_thenetwork",
        data: {
          chat_id: `chat_${prospectPhone}`,
          sender: prospectPhone,
        },
      });
      expect(typingRes.status).toBe(200);
      expect(await typingRes.json()).toMatchObject({
        ok: true,
        provider: "blooio",
        eventType: typingType,
        isStop: false,
        isMinor: false,
      });
    }

    expect(await store.isContactSuppressed(prospectKeyedHash)).toBeNull();
    expect((await bridge.checkContactFence({ phone: prospectPhone })).allowed).toBe(true);
    expect((await store.getOutreachMessage(queuedOutreach.id))?.status).toBe("queued");
    expect((await store.getBanditArm(arm.id))?.stopEvents).toBe(0);

    const realStopRes = await postBlooio({
      id: "evt_inbound_stop_1",
      type: "message.received",
      api_version: "2026-10-01",
      created_at: BASE_MS + 1_000,
      organization_id: "org_thenetwork",
      data: {
        message_id: "msg_in_stop_1",
        chat_id: `chat_${prospectPhone}`,
        sender: prospectPhone,
        recipient: "+14155550100",
        text: "STOP",
        protocol: "imessage",
      },
    });
    expect(realStopRes.status).toBe(200);
    expect(await realStopRes.json()).toMatchObject({
      ok: true,
      provider: "blooio",
      eventType: "message.received",
      isStop: true,
      platformSuppression: "local_only",
    });
    expect(await store.isContactSuppressed(prospectKeyedHash)).not.toBeNull();
    expect((await store.getOutreachMessage(queuedOutreach.id))?.status).toBe("blocked_stop");
    expect((await store.getBanditArm(arm.id))?.stopEvents).toBe(1);
  });

  test("outbound message.sent, message.delivered, and message.failed receipts do not self-suppress, enroll phantom intake candidates, or inflate reply telemetry", async () => {
    const ourLinePhone = "+14155550100";
    const recipientPhone = "+12125550142";
    const ourLineHash = keyedContactHash("phone", ourLinePhone, env)!;
    const recipientHash = keyedContactHash("phone", recipientPhone, env)!;
    const vennOpener = PERSONA_SOCIAL_PLAYBOOKS.venn.channelOpeners.x;

    const sentRes = await postBlooio({
      id: "evt_out_sent_1",
      type: "message.sent",
      api_version: "2026-10-01",
      created_at: BASE_MS + 2_000,
      organization_id: "org_thenetwork",
      data: {
        message_id: "msg_out_1",
        chat_id: `chat_${recipientPhone}`,
        channel_type: "blooio",
        kind: "sent",
        direction: "outbound",
        text: vennOpener,
        status: "sent",
        protocol: "imessage",
        sender: ourLinePhone,
        recipient: recipientPhone,
      },
    });
    expect(sentRes.status).toBe(200);
    expect(await sentRes.json()).toMatchObject({
      ok: true,
      provider: "blooio",
      eventType: "message.sent",
      isStop: false,
      isMinor: false,
    });

    const deliveredRes = await postBlooio({
      id: "evt_out_delivered_1",
      type: "message.delivered",
      api_version: "2026-10-01",
      created_at: BASE_MS + 3_000,
      organization_id: "org_thenetwork",
      data: {
        message_id: "msg_out_1",
        chat_id: `chat_${recipientPhone}`,
        channel_type: "blooio",
        kind: "delivered",
        direction: "outbound",
        text: `${vennOpener} Reply STOP anytime to opt out.`,
        status: "delivered",
        protocol: "imessage",
        sender: ourLinePhone,
        recipient: recipientPhone,
      },
    });
    expect(deliveredRes.status).toBe(200);
    expect(await deliveredRes.json()).toMatchObject({
      ok: true,
      provider: "blooio",
      eventType: "message.delivered",
      isStop: false,
      isMinor: false,
    });

    const failedRes = await postBlooio({
      id: "evt_out_failed_1",
      type: "message.failed",
      api_version: "2026-10-01",
      created_at: BASE_MS + 4_000,
      organization_id: "org_thenetwork",
      data: {
        message_id: "msg_out_2",
        chat_id: `chat_${recipientPhone}`,
        channel_type: "blooio",
        kind: "failed",
        direction: "outbound",
        text: vennOpener,
        status: "failed",
        protocol: "imessage",
        sender: ourLinePhone,
        recipient: recipientPhone,
        error: { code: "delivery_unconfirmed", message: "Carrier timeout" },
      },
    });
    expect(failedRes.status).toBe(200);
    expect(await failedRes.json()).toMatchObject({
      ok: true,
      provider: "blooio",
      eventType: "message.failed",
      isStop: false,
      isMinor: false,
    });

    expect(await store.isContactSuppressed(ourLineHash)).toBeNull();
    expect(await store.isContactSuppressed(recipientHash)).toBeNull();
    expect((await bridge.checkContactFence({ phone: ourLinePhone })).allowed).toBe(true);
    expect((await bridge.checkContactFence({ phone: recipientPhone })).allowed).toBe(true);
    expect(await store.listIntakeCandidates({ limit: 50 })).toHaveLength(0);

    const heatmapBeforeInbound = await fetch(`${server.url}/api/analytics/heatmap?channel=sms_opted_in`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(heatmapBeforeInbound.status).toBe(200);
    const hmBeforeJson = (await heatmapBeforeInbound.json()) as {
      cells: Array<{ delivered: number; replied: number; bounced: number }>;
    };
    const totalsBefore = hmBeforeJson.cells.reduce(
      (acc, cell) => ({
        delivered: acc.delivered + cell.delivered,
        replied: acc.replied + cell.replied,
        bounced: acc.bounced + cell.bounced,
      }),
      { delivered: 0, replied: 0, bounced: 0 },
    );
    expect(totalsBefore).toEqual({ delivered: 1, replied: 0, bounced: 1 });

    const inboundPositiveRes = await postBlooio({
      id: "evt_in_pos_1",
      type: "message.received",
      api_version: "2026-10-01",
      created_at: BASE_MS + 5_000,
      organization_id: "org_thenetwork",
      data: {
        message_id: "msg_in_pos_1",
        chat_id: `chat_${recipientPhone}`,
        direction: "inbound",
        sender: recipientPhone,
        recipient: ourLinePhone,
        text: "Sounds great, count me in!",
        protocol: "imessage",
      },
    });
    expect(inboundPositiveRes.status).toBe(200);
    expect(await store.listIntakeCandidates({ limit: 50 })).toHaveLength(1);
  });

  test("outbound direction on either envelope prevents reply intake and suppression", async () => {
    const sender = "+12125550161";
    const hash = keyedContactHash("phone", sender, env)!;
    const previous = await store.listIntakeCandidates({ limit: 50 });
    for (const [index, envelope] of [
      { direction: " Outbound ", data: { sender, text: "STOP" } },
      { direction: "outbound", type: "message.received", data: { sender, direction: "inbound", text: "I am 15" } },
      { direction: "outbound", data: { sender, text: "Sounds great, count me in!" } },
      { direction: "inbound", data: { direction: "outbound", sender, text: "STOP" } },
    ].entries()) {
      const response = await postBlooio({ id: `dir_${index}`, ...envelope });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ isStop: false, isMinor: false });
    }
    expect(await store.isContactSuppressed(hash)).toBeNull();
    expect(await store.listIntakeCandidates({ limit: 50 })).toHaveLength(previous.length);
  });

  test.each([
    { sender: "+12125550163", text: "Sounds great, count me in!" },
    { sender: "+12125550164", text: "STOP" },
    { sender: "+12125550165", text: "I am 15" },
  ])("an untyped callback with $text cannot suppress a sender or create a reply", async ({ sender, text }) => {
    const before = await store.listIntakeCandidates({ limit: 50 });
    const response = await postBlooio({ id: `untyped_${sender}`, data: { sender, text } });
    expect(response.status).toBe(200);
    expect(await store.isContactSuppressed(keyedContactHash("phone", sender, env)!)).toBeNull();
    expect(await store.listIntakeCandidates({ limit: 50 })).toHaveLength(before.length);
  });

  test("a signed contact opt-out suppresses without message text", async () => {
    const sender = "+12125550162";
    const response = await postBlooio({ id: "contact_optout", type: "contact.opt_out", data: { sender } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ isStop: true, isMinor: false });
    expect(await store.isContactSuppressed(keyedContactHash("phone", sender, env)!)).not.toBeNull();
  });
});
