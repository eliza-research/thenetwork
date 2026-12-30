import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";
import {
  BlooioClient,
  toStatus,
  toTransport,
  type BlooioLine,
} from "../src/blooio/client.ts";
import {
  MEDIA_HOST_ALLOWLIST,
  SIGNATURE_TOLERANCE_SECONDS,
  isAllowedMediaUrl,
  parseBlooioWebhook,
  signBlooioPayload,
  verifyBlooioSignature,
} from "../src/blooio/webhook.ts";
import { ChannelSendError } from "../src/types.ts";

const NOW_S = 1_760_000_000;
const NOW_MS = NOW_S * 1000;

function clientWithJson(body: unknown, opts: { status?: number; requireKnownSendStatus?: boolean } = {}): BlooioClient {
  return new BlooioClient({
    apiKey: "synthetic-v4-schema-test",
    requireKnownSendStatus: opts.requireKnownSendStatus,
    fetch: async () =>
      new Response(JSON.stringify(body), {
        status: opts.status ?? 200,
        headers: { "content-type": "application/json" },
      }),
  });
}

describe("Blooio v4 / v4.1 statuses and transports", () => {
  test("toStatus preserves existing statuses and accepts v4 pending and superseded cleanly", () => {
    for (const status of ["queued", "pending", "sent", "delivered", "read", "failed", "superseded"] as const) {
      expect(toStatus(status)).toBe(status);
    }
    expect(toStatus("unrecognized")).toBe("queued");
    expect(toStatus("unrecognized", "failed")).toBe("failed");
    expect(toStatus(null)).toBe("queued");
    expect(toStatus(undefined)).toBe("queued");
    expect(toStatus(42)).toBe("queued");
  });

  test("toTransport preserves existing transports and accepts v4/v4.1 business transports", () => {
    for (const transport of [
      "imessage",
      "sms",
      "rcs",
      "amb",
      "whatsapp",
      "whatsapp_business",
      "rcs_business",
      "pending",
      "unknown",
    ] as const) {
      expect(toTransport(transport)).toBe(transport);
    }
    expect(toTransport("carrier_pigeon")).toBeUndefined();
    expect(toTransport("")).toBeUndefined();
    expect(toTransport(null)).toBeUndefined();
  });

  test("BlooioClient.send accepts pending/superseded statuses and new transports even with requireKnownSendStatus", async () => {
    for (const status of ["queued", "pending", "sent", "delivered", "read", "failed", "superseded"] as const) {
      const client = clientWithJson(
        { id: `msg_${status}`, chat_id: "chat_1", status, protocol: "whatsapp_business" },
        { status: 201, requireKnownSendStatus: true },
      );
      const receipt = await client.send({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: `idem_${status}`,
      });
      expect(receipt).toMatchObject({
        providerMessageId: `msg_${status}`,
        chatId: "chat_1",
        status,
        transport: "whatsapp_business",
        replayed: false,
      });
    }

    for (const protocol of ["amb", "whatsapp", "whatsapp_business", "rcs_business"] as const) {
      const client = clientWithJson(
        { id: `msg_${protocol}`, status: "queued", protocol },
        { status: 201, requireKnownSendStatus: true },
      );
      const receipt = await client.send({
        to: "+12125550101",
        text: "hello",
        idempotencyKey: `idem_${protocol}`,
      });
      expect(receipt.transport).toBe(protocol);
    }

    const unknownClient = clientWithJson(
      { id: "msg_unknown", status: "unknown" },
      { status: 201, requireKnownSendStatus: true },
    );
    await expect(
      unknownClient.send({ to: "+12125550101", text: "hello", idempotencyKey: "idem_unknown" }),
    ).rejects.toMatchObject({
      name: ChannelSendError.name,
      failure: "retryable",
      status: 201,
    });
  });

  test("BlooioAdapter.receipt recognizes new v4/v4.1 transports", async () => {
    for (const protocol of ["amb", "whatsapp", "whatsapp_business", "rcs_business"] as const) {
      const adapter = new BlooioAdapter(
        clientWithJson({ data: { id: "msg_1", chat_id: "chat_1", status: "delivered", protocol } }),
        "+12125550100",
      );
      const receipt = await adapter.receipt({
        to: "+12125550199",
        text: "hello",
        idempotencyKey: `tn:rcpt-${protocol}`,
        providerMessageId: "msg_1",
        chatId: "chat_1",
      });
      expect(receipt).toMatchObject({
        providerMessageId: "msg_1",
        chatId: "chat_1",
        status: "delivered",
        transport: protocol,
      });
    }
  });
});

describe("BlooioClient optional banned flag parsing", () => {
  test("listNumbers parses banned boolean when present on /me/numbers and omits non-boolean values", async () => {
    const client = clientWithJson({
      data: [
        { phone_number: "+18085550101", is_active: true, suspended: false, banned: false, status: "active" },
        { phone_number: "+18085550102", is_active: false, suspended: true, banned: true, status: "banned" },
        { phone_number: "+18085550103", is_active: true, suspended: false, status: "active" },
        { phone_number: "+18085550104", is_active: true, suspended: false, banned: "yes", status: "active" },
      ],
    });
    const numbers: BlooioLine[] = await client.listNumbers();
    expect(numbers[0]?.banned).toBe(false);
    expect(numbers[1]?.banned).toBe(true);
    expect(numbers[2]?.banned).toBeUndefined();
    expect("banned" in numbers[2]!).toBe(false);
    expect(numbers[3]?.banned).toBeUndefined();
    expect("banned" in numbers[3]!).toBe(false);
  });

  test("listChannels parses banned boolean when present on /channels and omits non-boolean values", async () => {
    const client = clientWithJson({
      data: [
        { id: "ch_1", type: "blooio", address: "+18085550101", status: "active", banned: false },
        { id: "ch_2", type: "amb", address: null, status: "suspended", banned: true },
        { id: "ch_3", type: "whatsapp_business", address: "+18085550103", status: "active" },
        { id: "ch_4", type: "rcs_business", address: "+18085550104", status: "active", banned: null },
      ],
      has_more: false,
    });
    const page = await client.listChannels();
    expect(page.data[0]?.banned).toBe(false);
    expect(page.data[1]?.banned).toBe(true);
    expect(page.data[2]?.banned).toBeUndefined();
    expect(page.data[3]?.banned).toBeUndefined();
  });

  test("getMe parses devices[].banned when present", async () => {
    const client = clientWithJson({
      data: {
        auth_type: "api_key",
        valid: true,
        organization_id: "org_1",
        devices: [
          { phone_number: "+18085550101", is_active: false, suspended: true, banned: true, status: "banned" },
        ],
      },
    });
    const me = await client.getMe();
    expect(me.devices?.[0]?.banned).toBe(true);
  });
});

describe("Blooio v4 webhook safety.state_changed channel_id fallback and transports", () => {
  test("safety.state_changed uses channel_id when phone_number and channel_address are absent", () => {
    const ev = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_ch_1",
        type: "safety.state_changed",
        api_version: "2026-10-01",
        created_at: NOW_MS,
        data: {
          channel_id: "ch_live_v4_123",
          action: "reply_only",
          previous_action: "none",
          reasons: { spam_reports: 2 },
        },
      }),
      NOW_MS,
    );
    expect(ev).toEqual({
      kind: "safety",
      channel: "blooio",
      eventId: "evt_safety_ch_1",
      type: "safety.state_changed",
      action: "reply_only",
      previousAction: "none",
      reasons: { spam_reports: 2 },
      line: "ch_live_v4_123",
      at: NOW_MS,
    });
  });

  test("safety.state_changed preserves priority phone_number > channel_address > channel_id", () => {
    const withAll = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_prio_1",
        type: "safety.state_changed",
        created_at: NOW_MS,
        data: {
          phone_number: "+18085550100",
          channel_address: "+18085550200",
          channel_id: "ch_300",
          action: "pause_new",
        },
      }),
      NOW_MS,
    );
    expect(withAll.kind).toBe("safety");
    if (withAll.kind === "safety") expect(withAll.line).toBe("+18085550100");

    const withAddressAndChannelId = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_prio_2",
        type: "safety.state_changed",
        created_at: NOW_MS,
        data: {
          phone_number: "   ",
          channel_address: "+18085550200",
          channel_id: "ch_300",
          action: "pause_new",
        },
      }),
      NOW_MS,
    );
    expect(withAddressAndChannelId.kind).toBe("safety");
    if (withAddressAndChannelId.kind === "safety") expect(withAddressAndChannelId.line).toBe("+18085550200");

    const withTrimmedChannelId = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_prio_3",
        type: "safety.state_changed",
        created_at: NOW_MS,
        data: {
          phone_number: "",
          channel_address: "  ",
          channel_id: "  ch_trimmed_400  ",
          action: "review",
        },
      }),
      NOW_MS,
    );
    expect(withTrimmedChannelId.kind).toBe("safety");
    if (withTrimmedChannelId.kind === "safety") expect(withTrimmedChannelId.line).toBe("ch_trimmed_400");

    const withNone = parseBlooioWebhook(
      JSON.stringify({
        id: "evt_safety_prio_4",
        type: "safety.state_changed",
        created_at: NOW_MS,
        data: {
          channel_id: "   ",
          action: "review",
        },
      }),
      NOW_MS,
    );
    expect(withNone.kind).toBe("safety");
    if (withNone.kind === "safety") expect(withNone.line).toBeUndefined();
  });

  test("inbound and status webhooks preserve new v4/v4.1 transports", () => {
    for (const protocol of ["amb", "whatsapp", "whatsapp_business", "rcs_business"] as const) {
      const inbound = parseBlooioWebhook(
        JSON.stringify({
          id: `evt_in_${protocol}`,
          type: "message.received",
          created_at: NOW_MS,
          data: {
            message_id: `msg_in_${protocol}`,
            sender: "+12125550101",
            text: "hi",
            protocol,
          },
        }),
        NOW_MS,
      );
      expect(inbound.kind).toBe("message");
      if (inbound.kind === "message") expect(inbound.transport).toBe(protocol);

      const status = parseBlooioWebhook(
        JSON.stringify({
          id: `evt_st_${protocol}`,
          type: "message.delivered",
          created_at: NOW_MS,
          data: {
            message_id: `msg_st_${protocol}`,
            protocol,
          },
        }),
        NOW_MS,
      );
      expect(status.kind).toBe("status");
      if (status.kind === "status") expect(status.transport).toBe(protocol);
    }
  });

  test("webhook signature verification, 300s window, and media host allowlist remain intact", () => {
    const raw = JSON.stringify({ id: "evt_sig_keep", type: "safety.state_changed", data: { channel_id: "ch_1" } });
    const signingKey = "test-secret";
    const header = signBlooioPayload(signingKey, raw, NOW_S);
    expect(SIGNATURE_TOLERANCE_SECONDS).toBe(300);
    expect(verifyBlooioSignature(signingKey, header, raw, NOW_S + 300)).toEqual({ ok: true, timestamp: NOW_S });
    expect(verifyBlooioSignature(signingKey, header, raw, NOW_S + 301)).toEqual({ ok: false, reason: "stale" });
    expect(verifyBlooioSignature(signingKey, header, `${raw} `, NOW_S)).toEqual({ ok: false, reason: "mismatch" });
    expect(MEDIA_HOST_ALLOWLIST).toEqual(["blooio.com", "backend.blooio.com", "api.blooio.com", "media.blooio.com"]);
    expect(isAllowedMediaUrl("https://bucket.blooio.com/att/1.jpg", { PLATFORM_ENV: "production" })).toBe(true);
    expect(isAllowedMediaUrl("https://evil.example/att/1.jpg", { PLATFORM_ENV: "production" })).toBe(false);
  });
});
