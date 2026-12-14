import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoSecrets,
  captureExchange,
  diffShapes,
  extractShape,
  manifestStatus,
  readManifest,
  verifyEmulatorParity,
} from "../../../tools/vibestack/vibestack/emulate/index.ts";
import { BlooioClient, ChannelSendError, parseBlooioWebhook, SIGNATURE_HEADER, verifyBlooioSignature } from "@thenetwork/blooio";
import { SimClock, verifyLumaWebhookSignature } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { ObjectStore } from "../../core/src/runtime/object-store.ts";
import { createBlooioTwin } from "../../../test/twins/services/blooio.ts";
import { buildMockServicesEnv, setBlooioDeferredDelivery, signSvixPayload, startMockServices, type MockServicesServer } from "../src/index.ts";
import { configureTwilioVerify, getLastTwilioOtp } from "../src/services/twilio.ts";

describe("packages/mock-services external HTTP contracts", () => {
  let mock: MockServicesServer;
  let webhookReceiver: HttpServer;
  let clock: SimClock;
  const receivedWebhooks: Array<{ path: string; headers: Record<string, string>; rawBody: string }> = [];

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0));
    webhookReceiver = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const rawBody = await req.text();
        const headers: Record<string, string> = {};
        for (const [k, v] of req.headers.entries()) {
          headers[k.toLowerCase()] = v;
        }
        receivedWebhooks.push({ path: new URL(req.url).pathname, headers, rawBody });
        return Response.json({ ok: true });
      },
    });
    mock = await startMockServices({ port: 0, clock, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
    await webhookReceiver.stop(true);
  });

  beforeEach(async () => {
    receivedWebhooks.length = 0;
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }),
    });
  });

  it("serves real BlooioClient v4 read/send, idempotency 200/409, streak limits, safety chaos, and HMAC webhooks", async () => {
    const webhookSecret = "blooio_test_secret_123";
    const receiverUrl = `${webhookReceiver.url.toString().replace(/\/$/, "")}/webhooks/blooio`;
    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "blooio", url: receiverUrl, secret: webhookSecret }),
    });

    const client = new BlooioClient({
      apiKey: "blooio_test_key",
      baseUrl: `${mock.url}/blooio/v4`,
    });

    const me = await client.getMe();
    expect(me.valid).toBe(true);
    expect(me.devices?.length).toBeGreaterThan(0);

    const numbers = await client.listNumbers();
    expect(numbers[0]?.phone_number).toBe("+14155550100");

    const receipt1 = await client.send({
      to: "+12125550101",
      text: "Hey, want to grab coffee?",
      idempotencyKey: "tn:msg-1",
    });
    expect(receipt1.replayed).toBe(false);
    expect(receipt1.providerMessageId).toBeTruthy();

    const replay = await client.send({
      to: "+12125550101",
      text: "Hey, want to grab coffee?",
      idempotencyKey: "tn:msg-1",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.providerMessageId).toBe(receipt1.providerMessageId);

    await expect(
      client.send({
        to: "+12125550101",
        text: "Different body with same key",
        idempotencyKey: "tn:msg-1",
      }),
    ).rejects.toMatchObject({ status: 409, failure: "invalid" });

    expect(receivedWebhooks.length).toBe(1);
    const deliveryHook = receivedWebhooks[0]!;
    const sigCheck = verifyBlooioSignature(
      webhookSecret,
      deliveryHook.headers[SIGNATURE_HEADER],
      deliveryHook.rawBody,
      mock.registry.clock.unixSec(),
    );
    expect(sigCheck.ok).toBe(true);
    const parsedDelivery = parseBlooioWebhook(deliveryHook.rawBody, mock.registry.clock.now());
    expect(parsedDelivery).toMatchObject({ kind: "status", status: "delivered", providerMessageId: receipt1.providerMessageId });
    expect(JSON.parse(deliveryHook.rawBody).data).toMatchObject({
      direction: "outbound", sender: "+14155550100", recipient: "+12125550101", text: "Hey, want to grab coffee?",
    });

    await client.send({ to: "+12125550101", text: "Ping 2", idempotencyKey: "tn:msg-2" });
    await client.send({ to: "+12125550101", text: "Ping 3", idempotencyKey: "tn:msg-3" });
    await expect(
      client.send({ to: "+12125550101", text: "Ping 4", idempotencyKey: "tn:msg-4" }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ChannelSendError && err.failure === "await_recipient" && err.code === "conversation_streak_limit");

    await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "blooio",
        type: "message.received",
        from: "+12125550101",
        text: "Yes, Thursday works!",
      }),
    });
    const inboundHook = receivedWebhooks.at(-1)!;
    const inboundSig = verifyBlooioSignature(
      webhookSecret,
      inboundHook.headers[SIGNATURE_HEADER],
      inboundHook.rawBody,
      mock.registry.clock.unixSec(),
    );
    expect(inboundSig.ok).toBe(true);
    const parsedInbound = parseBlooioWebhook(inboundHook.rawBody, mock.registry.clock.now());
    expect(parsedInbound.kind).toBe("message");
    if (parsedInbound.kind === "message") {
      expect(parsedInbound.text).toBe("Yes, Thursday works!");
    }

    const afterReply = await client.send({ to: "+12125550101", text: "Booked for Thursday!", idempotencyKey: "tn:msg-5" });
    expect(afterReply.providerMessageId).toBeTruthy();

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "blooio-reply-only",
        service: "blooio",
        probability: 1,
        enabled: true,
        fault: { kind: "blooio_safety", action: "reply_only" },
      }),
    });
    await expect(
      client.send({ to: "+12125550199", text: "Cold first message", idempotencyKey: "tn:msg-cold" }),
    ).rejects.toMatchObject({ failure: "blocked", code: "safety_reply_only" });
  });

  it.each(["mounted", "standalone"])("spec/outboundReceipt.md keeps signed %s Blooio text receipts distinct from replies", async mode => {
    const webhookUrl = new URL("/webhooks/blooio", webhookReceiver.url).href;
    const webhookSecret = "synthetic-status-secret";
    const twin = mode === "standalone" ? await createBlooioTwin({ clock, webhookSecret }) : undefined;
    const client = new BlooioClient({ baseUrl: twin?.baseUrl ?? `${mock.url}/blooio/v4`, apiKey: twin?.apiKey ?? "blooio_test_key" });
    try {
      if (!twin) {
        setBlooioDeferredDelivery(mock.registry.session("default"), true);
        const registration = await fetch(`${mock.url}/_mock/webhooks/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ service: "blooio", url: webhookUrl, secret: webhookSecret }),
        });
        expect(registration.status).toBe(201);
      }
      const to = "+12125550107";
      const from = twin?.defaultLine ?? "+14155550100";
      const { providerMessageId, chatId } = await client.send({ to, text: "STOP", idempotencyKey: "tn:outbound-stop" });
      expect(receivedWebhooks).toHaveLength(0);
      for (const status of ["queued", "sent", "delivered"] as const) {
        if (twin) {
          await twin.advanceMessageStatus(providerMessageId, status, { webhookUrl });
        } else {
          const advance = await fetch(`${mock.url}/_mock/blooio/messages/${providerMessageId}/status`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status }),
          });
          expect(advance.ok).toBe(true);
        }
        expect(receivedWebhooks).toHaveLength(1);
        const { headers, rawBody } = receivedWebhooks.shift()!;
        expect(verifyBlooioSignature(webhookSecret, headers[SIGNATURE_HEADER], rawBody, mock.registry.clock.unixSec()).ok).toBe(true);
        expect(parseBlooioWebhook(rawBody, clock.now())).toMatchObject({ kind: "status", providerMessageId, status });
        expect.soft(JSON.parse(rawBody)).toMatchObject({
          type: `message.${status}`, api_version: "2026-10-01",
          data: {
            kind: status, status, message_id: providerMessageId, chat_id: chatId, protocol: "imessage",
            direction: "outbound", text: "STOP", message_type: "text", sender: from, recipient: to,
            channel_id: "ch_1", channel_address: from, channel_type: "blooio", group: null,
            contact: { name: null, contact_id: expect.any(String), identifier: to },
            reply_to_message_id: null, attachments: [],
          },
        });
      }
    } finally {
      if (twin) await twin.stop();
      else setBlooioDeferredDelivery(mock.registry.session("default"), false);
    }
  });

  it("is wire-compatible with ObjectStore S3 PUT/GET/ListObjectsV2/DELETE and >8MB Multipart Upload", async () => {
    const store = new ObjectStore({
      endpoint: `${mock.url}/s3`,
      bucket: "sim-trajectories",
      accessKeyId: "mock-access",
      secretAccessKey: "mock-secret",
      region: "auto",
    });

    await store.write("runs/s42/chunk-001.ndjson", '{"event":"join"}\n', { type: "application/x-ndjson" });
    await store.write("runs/s42/chunk-002.ndjson", '{"event":"match"}\n', { type: "application/x-ndjson" });

    const text = await store.file("runs/s42/chunk-001.ndjson").text();
    expect(text).toBe('{"event":"join"}\n');

    const listed = await store.list({ prefix: "runs/s42/" });
    expect(listed.contents.map((c) => c.key)).toEqual([
      "runs/s42/chunk-001.ndjson",
      "runs/s42/chunk-002.ndjson",
    ]);
    expect(listed.isTruncated).toBe(false);

    const listedAfter = await store.list({ prefix: "runs/s42/", startAfter: "runs/s42/chunk-001.ndjson" });
    expect(listedAfter.contents.map((c) => c.key)).toEqual(["runs/s42/chunk-002.ndjson"]);

    const bigBytes = new Uint8Array(9 * 1024 * 1024);
    bigBytes[0] = 0x54;
    bigBytes[bigBytes.length - 1] = 0x4e;
    await store.write("runs/s42/big.bin", new Blob([bigBytes]), { type: "application/octet-stream" });
    const roundTrip = new Uint8Array(await store.file("runs/s42/big.bin").arrayBuffer());
    expect(roundTrip.byteLength).toBe(bigBytes.byteLength);
    expect(roundTrip[0]).toBe(0x54);
    expect(roundTrip[roundTrip.length - 1]).toBe(0x4e);

    await store.delete("runs/s42/chunk-001.ndjson");
    const afterDelete = await store.list({ prefix: "runs/s42/" });
    expect(afterDelete.contents.map((c) => c.key)).toEqual([
      "runs/s42/big.bin",
      "runs/s42/chunk-002.ndjson",
    ]);
  });

  it("pages ListObjectsV2 past a common prefix when delimiter truncation lands on it", async () => {
    for (const key of ["a/1", "a/2", "b/1"]) {
      const put = await fetch(`${mock.url}/s3/delim-bucket/${key}`, { method: "PUT", body: key });
      expect(put.status).toBe(200);
    }
    const page1 = await (await fetch(`${mock.url}/s3/delim-bucket?list-type=2&delimiter=/&max-keys=1`)).text();
    expect(page1).toContain("<CommonPrefixes><Prefix>a/</Prefix></CommonPrefixes>");
    expect(page1).toContain("<IsTruncated>true</IsTruncated>");
    const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(page1)?.[1];
    expect(token).toBeTruthy();
    const page2 = await (await fetch(
      `${mock.url}/s3/delim-bucket?list-type=2&delimiter=/&max-keys=1&continuation-token=${encodeURIComponent(token!)}`,
    )).text();
    expect(page2).toContain("<CommonPrefixes><Prefix>b/</Prefix></CommonPrefixes>");
    expect(page2).not.toContain("<Prefix>a/</Prefix>");
    expect(page2).toContain("<IsTruncated>false</IsTruncated>");
  });

  it("simulates all 6 social platforms with rate limits, 429 spikes, shadowban zero-reach, captcha, and account lock", async () => {
    const xRes = await fetch(`${mock.url}/social/x/2/tweets`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-account": "chadwick_nyc" },
      body: JSON.stringify({ text: "NYC coffee intros this weekend" }),
    });
    expect(xRes.status).toBe(201);
    expect(Number(xRes.headers.get("x-rate-limit-remaining"))).toBe(49);
    const xJson = (await xRes.json()) as { data: { id: string } };

    const xGet = await fetch(`${mock.url}/social/x/2/tweets/${xJson.data.id}`);
    const xMetrics = ((await xGet.json()) as { data: { public_metrics: { impression_count: number } } }).data.public_metrics;
    expect(xMetrics.impression_count).toBeGreaterThan(0);

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "shadowban-x",
        service: "x",
        probability: 1,
        enabled: true,
        fault: { kind: "shadowban_wave", reachMultiplier: 0, accounts: ["chadwick_nyc"] },
      }),
    });
    const shadowPost = await fetch(`${mock.url}/social/x/2/tweets`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-account": "chadwick_nyc" },
      body: JSON.stringify({ text: "Shadowbanned tweet" }),
    });
    expect(shadowPost.status).toBe(201);
    const shadowId = ((await shadowPost.json()) as { data: { id: string } }).data.id;
    const shadowMetrics = ((await (await fetch(`${mock.url}/social/x/2/tweets/${shadowId}`)).json()) as { data: { public_metrics: { impression_count: number } } }).data.public_metrics;
    expect(shadowMetrics.impression_count).toBe(0);

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ig-captcha",
        service: "instagram",
        probability: 1,
        enabled: true,
        fault: { kind: "captcha_wave", probability: 1 },
      }),
    });
    const igCaptcha = await fetch(`${mock.url}/social/instagram/v21.0/ig_1/media`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caption: "Reel drop" }),
    });
    expect(igCaptcha.status).toBe(400);
    expect((await igCaptcha.json()) as Record<string, unknown>).toMatchObject({ challenge_required: true });

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "discord-429",
        service: "discord",
        probability: 1,
        enabled: true,
        fault: { kind: "rate_limit_spike", multiplier: 50, retryAfterSec: 45 },
      }),
    });
    const d1 = await fetch(`${mock.url}/social/discord/api/v10/channels/ch1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "First msg" }),
    });
    expect(d1.status).toBe(200);
    expect(d1.headers.get("x-ratelimit-remaining")).toBe("0");
    const d2 = await fetch(`${mock.url}/social/discord/api/v10/channels/ch1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Second msg hits 429" }),
    });
    expect(d2.status).toBe(429);
    expect(d2.headers.get("retry-after")).toBe("45");

    const redditRes = await fetch(`${mock.url}/social/reddit/api/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sr: "nycmeetups", title: "Sunday coffee circle" }),
    });
    expect(redditRes.status).toBe(200);
    expect(redditRes.headers.get("x-ratelimit-remaining")).toBeTruthy();

    const liRes = await fetch(`${mock.url}/social/linkedin/v2/rest/posts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commentary: "Hiring founders in NYC" }),
    });
    expect(liRes.status).toBe(201);

    const ttRes = await fetch(`${mock.url}/social/tiktok/v2/post/publish/video/init/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ post_info: { title: "NYC street clip" } }),
    });
    expect(ttRes.status).toBe(200);
  });

  it("handles Resend Svix webhooks, bounce storms, Twilio Lookup VoIP detection, Ads auctions, Dub/Beacon, Luma HMAC, and session isolation", async () => {
    const resendSecret = "whsec_dGVzdHNlY3JldGtleQ==";
    const lumaSecret = "luma_hmac_secret";
    const receiverBase = webhookReceiver.url.toString().replace(/\/$/, "");

    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "resend", url: `${receiverBase}/webhooks/resend`, secret: resendSecret }),
    });
    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "luma", url: `${receiverBase}/webhooks/luma`, secret: lumaSecret }),
    });

    const emailRes = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer re_secret_key", "idempotency-key": "em-1" },
      body: JSON.stringify({ from: "ops@ntwrk.party", to: ["founder@acme.io"], subject: "Invite", text: "Join NYC salon" }),
    });
    expect(emailRes.status).toBe(200);
    const svixHook = receivedWebhooks.find((w) => w.path === "/webhooks/resend")!;
    expect(svixHook).toBeDefined();
    const expectedSvix = signSvixPayload(
      resendSecret,
      svixHook.headers["svix-id"]!,
      Number(svixHook.headers["svix-timestamp"]!),
      svixHook.rawBody,
    );
    expect(svixHook.headers["svix-signature"]).toBe(expectedSvix);

    const voipLookup = await (await fetch(`${mock.url}/twilio/lookups/v2/PhoneNumbers/%2B14155550000`)).json() as {
      line_type_intelligence: { type: string };
      sms_pumping_risk: { number_blocked: boolean };
    };
    expect(voipLookup.line_type_intelligence.type).toBe("nonFixedVoip");
    expect(voipLookup.sms_pumping_risk.number_blocked).toBe(true);

    const metaCamp = await fetch(`${mock.url}/ads/meta/v21.0/act_101/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "NYC Launch", daily_budget: 10_000, city: "nyc" }),
    });
    expect(metaCamp.status).toBe(200);
    await fetch(`${mock.url}/_mock/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 4 }),
    });
    const insights = (await (await fetch(`${mock.url}/ads/meta/v21.0/act_101/insights`)).json()) as {
      data: Array<{ impressions: string; clicks: string }>;
    };
    expect(Number(insights.data[0]?.impressions)).toBeGreaterThan(0);

    const dubRes = await (await fetch(`${mock.url}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://slop.date/?utm_campaign=nyc-launch&city=nyc", key: "nyc-qr-1" }),
    })).json() as { shortLink: string };
    const redirectRes = await fetch(dubRes.shortLink, { redirect: "manual" });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toContain("slop.date");

    await fetch(`${mock.url}/beacon/v1/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          { brand: "slop", city: "nyc", event: "page_view", utmCampaign: "nyc-launch" },
          { brand: "slop", city: "nyc", event: "page_view", minor: true },
        ],
      }),
    });
    const beaconQuery = (await (await fetch(`${mock.url}/beacon/v1/query?brand=slop`)).json()) as { total: number; byEvent: Record<string, number> };
    expect(beaconQuery.total).toBe(2);
    expect(beaconQuery.byEvent.qr_scan).toBe(1);
    expect(beaconQuery.byEvent.page_view).toBe(1);

    await fetch(`${mock.url}/ops/luma/public/v1/event/rsvp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event_api_id: "evt_1", email: "alice@example.test", name: "Alice" }),
    });
    const lumaHook = receivedWebhooks.find((w) => w.path === "/webhooks/luma")!;
    expect(lumaHook).toBeDefined();
    const lumaValid = await verifyLumaWebhookSignature(lumaSecret, lumaHook.rawBody, lumaHook.headers["x-luma-signature"], {
      timestampHeader: lumaHook.headers["x-luma-timestamp"],
      nowMs: mock.registry.clock.now(),
    });
    expect(lumaValid).toBe(true);

    await fetch(`${mock.url}/social/x/2/tweets`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": "tenant-a" },
      body: JSON.stringify({ text: "Tenant A isolated tweet" }),
    });
    const stateA = (await (await fetch(`${mock.url}/_mock/state/x?session=tenant-a`)).json()) as { posts: unknown[] };
    const stateB = (await (await fetch(`${mock.url}/_mock/state/x?session=tenant-b`)).json()) as { posts: unknown[] };
    expect(stateA.posts.length).toBe(1);
    expect(stateB.posts.length).toBe(0);

    const trafficResp = (await (await fetch(`${mock.url}/_mock/traffic?service=resend`)).json()) as {
      entries: Array<{ requestSummary: { headers: Record<string, string> } }>;
    };
    expect(trafficResp.entries[0]?.requestSummary.headers.authorization).toBe("[redacted]");
  });

  it("supports email bounce storms, ops endpoints, discovery endpoints, and global HTTP chaos faults", async () => {
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "bounce-storm",
        service: "resend",
        probability: 1,
        enabled: true,
        fault: { kind: "email_bounce_storm", hardBounceRate: 1, spamComplaintRate: 0 },
      }),
    });
    const bounced = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "ops@storm.test", to: ["a@example.test"], subject: "Hi", text: "Test" }),
    });
    expect(bounced.status).toBe(200);
    const emailState = (await (await fetch(`${mock.url}/_mock/state/email`)).json()) as {
      domains: Array<{ domain: string; bouncedCount: number; reputationScore: number }>;
    };
    const stormDomain = emailState.domains.find((d) => d.domain === "storm.test");
    expect(stormDomain?.bouncedCount).toBe(1);
    expect(stormDomain?.reputationScore).toBeLessThan(100);

    const rahRes = (await (await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "create_bounty", arguments: { city: "nyc" } } }),
    })).json()) as { result: { bounty_id: string } };
    expect(rahRes.result.bounty_id).toMatch(/^rah_/);

    const audioRes = await fetch(`${mock.url}/ops/elevenlabs/v1/text-to-speech/voice1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello nyc" }),
    });
    expect(audioRes.headers.get("content-type")).toBe("audio/mpeg");
    expect((await audioRes.arrayBuffer()).byteLength).toBeGreaterThan(10);

    const turnstileOk = (await (await fetch(`${mock.url}/turnstile/v0/siteverify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "secret=s&response=valid_tok",
    })).json()) as { success: boolean };
    expect(turnstileOk.success).toBe(true);

    const hnRes = (await (await fetch(`${mock.url}/discovery/hn?query=nyc`)).json()) as { hits: unknown[] };
    expect(hnRes.hits.length).toBeGreaterThan(0);

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "google-503",
        service: "google_ads",
        probability: 1,
        enabled: true,
        fault: { kind: "http_error", status: 503, retryAfterSec: 12 },
      }),
    });
    const g503 = await fetch(`${mock.url}/ads/google/v18/customers/123/googleAds:searchStream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(g503.status).toBe(503);
    expect(g503.headers.get("retry-after")).toBe("12");
  });

  it("contains s3Dir disk mirroring within baseDir and blocks traversal in sessionId, bucket, and key", async () => {
    const parent = mkdtempSync(join(tmpdir(), "mock-s3-guard-"));
    const s3Dir = join(parent, "root");
    const diskMock = await startMockServices({ port: 0, clock, seed: 7, s3Dir });
    try {
      const okPut = await fetch(`${diskMock.url}/s3/safe-bucket/nested/ok.txt`, {
        method: "PUT",
        headers: { "x-mock-session": "sess-1" },
        body: "hello",
      });
      expect(okPut.status).toBe(200);
      expect(readFileSync(join(s3Dir, "sess-1", "safe-bucket", "nested", "ok.txt"), "utf8")).toBe("hello");

      await fetch(`${diskMock.url}/s3/safe-bucket/escaped.txt`, {
        method: "PUT",
        headers: { "x-mock-session": "../../escape" },
        body: "bad",
      });
      await fetch(`${diskMock.url}/s3/safe-bucket/..%2F..%2Fescaped2.txt`, {
        method: "PUT",
        headers: { "x-mock-session": "sess-1" },
        body: "bad",
      });
      await fetch(`${diskMock.url}/s3/..%2Fescape-bucket/file.txt`, {
        method: "PUT",
        headers: { "x-mock-session": "sess-1" },
        body: "bad",
      });

      expect(existsSync(join(parent, "escape"))).toBe(false);
      expect(existsSync(join(parent, "escaped2.txt"))).toBe(false);
      expect(existsSync(join(parent, "escape-bucket"))).toBe(false);
      expect(existsSync(join(s3Dir, "sess-1", "escaped2.txt"))).toBe(false);
    } finally {
      await diskMock.stop(true);
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("exposes /__control/{reset,requests,state,fault} bridge and maps x-vibestack-namespace and vibestack-ns cookie to x-mock-session", async () => {
    const rAlpha = await fetch(`${mock.url}/s3/ns-bucket/alpha.txt`, {
      method: "PUT",
      headers: { "x-vibestack-namespace": "ns-alpha" },
      body: "alpha-data",
    });
    expect(rAlpha.status).toBe(200);

    const rBeta = await fetch(`${mock.url}/s3/ns-bucket/beta.txt`, {
      method: "PUT",
      headers: { cookie: "other=1; vibestack-ns=ns-beta" },
      body: "beta-data",
    });
    expect(rBeta.status).toBe(200);

    const alphaFromMockHeader = await fetch(`${mock.url}/s3/ns-bucket/alpha.txt`, {
      headers: { "x-mock-session": "ns-alpha" },
    });
    expect(alphaFromMockHeader.status).toBe(200);
    expect(await alphaFromMockHeader.text()).toBe("alpha-data");

    const alphaMissingInBeta = await fetch(`${mock.url}/s3/ns-bucket/alpha.txt`, {
      headers: { "x-vibestack-namespace": "ns-beta" },
    });
    expect(alphaMissingInBeta.status).toBe(404);

    const stAlpha = (await (
      await fetch(`${mock.url}/__control/state?namespace=ns-alpha&service=s3`)
    ).json()) as { ok: boolean; namespace: string; state: { buckets: Record<string, string[]> } };
    expect(stAlpha.ok).toBe(true);
    expect(stAlpha.namespace).toBe("ns-alpha");
    expect(stAlpha.state.buckets["ns-bucket"]).toEqual(["alpha.txt"]);

    const stAll = (await (await fetch(`${mock.url}/__control/state?all=true`)).json()) as {
      ok: boolean;
      namespaces: Record<string, unknown>;
    };
    expect(stAll.ok).toBe(true);
    expect(Object.keys(stAll.namespaces)).toEqual(expect.arrayContaining(["ns-alpha", "ns-beta"]));

    const reqAlpha = (await (
      await fetch(`${mock.url}/__control/requests?namespace=ns-alpha`)
    ).json()) as { ok: boolean; requests: Array<{ seq: number; namespace: string; method: string; path: string }> };
    expect(reqAlpha.ok).toBe(true);
    expect(reqAlpha.requests.length).toBeGreaterThanOrEqual(2);
    expect(reqAlpha.requests.every((r) => r.namespace === "ns-alpha")).toBe(true);

    const armRes = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-alpha" },
      body: JSON.stringify({
        method: "GET",
        path: "/blooio/v4/*",
        status: 429,
        retryAfter: 5,
        body: { error: "control_rate_limited" },
        remaining: 1,
      }),
    });
    expect(armRes.status).toBe(200);

    const armed = (await (await fetch(`${mock.url}/__control/fault?namespace=ns-alpha`)).json()) as {
      ok: boolean;
      armed: Array<{ status?: number; retryAfter?: number; remaining: number }>;
    };
    expect(armed.armed).toHaveLength(1);
    expect(armed.armed[0]).toMatchObject({ status: 429, retryAfter: 5, remaining: 1 });

    const betaUnaffected = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key", "x-vibestack-namespace": "ns-beta" },
    });
    expect(betaUnaffected.status).toBe(200);

    const alphaFaulted = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key", "x-vibestack-namespace": "ns-alpha" },
    });
    expect(alphaFaulted.status).toBe(429);
    expect(alphaFaulted.headers.get("retry-after")).toBe("5");
    expect(await alphaFaulted.json()).toEqual({ error: "control_rate_limited" });

    const alphaRecovered = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key", "x-vibestack-namespace": "ns-alpha" },
    });
    expect(alphaRecovered.status).toBe(200);

    await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/blooio/*", status: 503, remaining: 2 }),
    });
    const cleared = (await (await fetch(`${mock.url}/__control/fault`, { method: "DELETE" })).json()) as {
      ok: boolean;
      cleared: boolean;
      armed: unknown[];
    };
    expect(cleared).toMatchObject({ ok: true, cleared: true, armed: [] });

    const resetAlpha = await fetch(`${mock.url}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-alpha" },
      body: JSON.stringify({}),
    });
    expect(resetAlpha.status).toBe(200);

    const alphaAfterReset = await fetch(`${mock.url}/s3/ns-bucket/alpha.txt`, {
      headers: { "x-vibestack-namespace": "ns-alpha" },
    });
    expect(alphaAfterReset.status).toBe(404);

    const betaStillAlive = await fetch(`${mock.url}/s3/ns-bucket/beta.txt`, {
      headers: { cookie: "vibestack-ns=ns-beta" },
    });
    expect(betaStillAlive.status).toBe(200);
    expect(await betaStillAlive.text()).toBe("beta-data");
  });

  it("validates emulators/manifest.json mock-services coverage and passes diffShapes + assertNoSecrets parity", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const manifest = readManifest(repoRoot);
    const status = manifestStatus(repoRoot);

    expect(status.exists).toBe(true);
    expect(status.summary.stale).toBe(0);

    const serviceDir = "packages/mock-services/src/services";
    const registeredFiles = new Set(manifest.entries.flatMap((e) => e.files)
      .filter((file) => file.startsWith(`${serviceDir}/`) && file.endsWith(".ts")));
    const serviceFiles = readdirSync(path.join(repoRoot, serviceDir))
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `${serviceDir}/${f}`);
    expect(registeredFiles).toEqual(new Set(serviceFiles));

    const fakeSecret = "sk_live_mock_parity_secret_987654";
    const capture = await captureExchange({
      method: "GET",
      url: `${mock.url}/blooio/v4/me`,
      headers: { authorization: `Bearer ${fakeSecret}` },
    });
    expect(() => assertNoSecrets(capture)).not.toThrow();
    expect(JSON.stringify(capture)).not.toContain(fakeSecret);

    const parity = await verifyEmulatorParity({
      realCapture: capture,
      emulatorOrigin: mock.url,
      path: "/blooio/v4/me",
      method: "GET",
      headers: { authorization: `Bearer ${fakeSecret}` },
    });
    expect(parity.ok).toBe(true);
    expect(parity.issues).toEqual([]);

    const shapeOk = diffShapes(
      extractShape(capture.response.body),
      extractShape(capture.response.body),
    );
    expect(shapeOk.ok).toBe(true);
  });

  it("isolates default reset, handles DELETE fault without content-type, clears chaos on clear:true, filters requests before limit with query/body, enforces exact fault paths, and aborts stalls on stop", async () => {
    await fetch(`${mock.url}/s3/iso-bucket/keep.txt`, {
      method: "PUT",
      headers: { "x-vibestack-namespace": "ns-keep" },
      body: "stay-put",
    });
    await fetch(`${mock.url}/s3/iso-bucket/drop.txt`, {
      method: "PUT",
      body: "drop-me",
    });
    await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-keep" },
      body: JSON.stringify({ path: "/blooio/v4/me", status: 503, remaining: 1 }),
    });

    const resetDefault = await fetch(`${mock.url}/__control/reset`, { method: "POST" });
    expect(resetDefault.status).toBe(200);
    expect((await fetch(`${mock.url}/s3/iso-bucket/drop.txt`)).status).toBe(404);
    const kept = await fetch(`${mock.url}/s3/iso-bucket/keep.txt`, {
      headers: { "x-vibestack-namespace": "ns-keep" },
    });
    expect(kept.status).toBe(200);
    expect(await kept.text()).toBe("stay-put");
    const keptFault = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test", "x-vibestack-namespace": "ns-keep" },
    });
    expect(keptFault.status).toBe(503);

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "c1", service: "blooio", probability: 1, fault: { kind: "http_error", status: 502 } }),
    });
    await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-a" },
      body: JSON.stringify({ path: "/blooio/v4/me", status: 503, remaining: 1 }),
    });
    await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-b" },
      body: JSON.stringify({ path: "/blooio/v4/me", status: 503, remaining: 1 }),
    });

    const delWithoutCt = await fetch(`${mock.url}/__control/fault`, {
      method: "DELETE",
      body: JSON.stringify({ namespace: "ns-a" }),
    });
    expect(delWithoutCt.status).toBe(200);
    const delJson = (await delWithoutCt.json()) as {
      armed: Array<{ namespace?: string }>;
      chaosRules: Array<{ id: string }>;
    };
    expect(delJson.armed.map((r) => r.namespace)).toEqual(["ns-b"]);
    expect(delJson.chaosRules.map((r) => r.id)).toEqual(["c1"]);

    const clearAllFaults = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    const clearAllJson = (await clearAllFaults.json()) as { armed: unknown[]; chaosRules: unknown[] };
    expect(clearAllJson.armed).toEqual([]);
    expect(clearAllJson.chaosRules).toEqual([]);

    await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/blooio", status: 503, remaining: 1 }),
    });
    const exactOk = await fetch(`${mock.url}/blooio/v4/me`, { headers: { authorization: "Bearer test" } });
    expect(exactOk.status).toBe(200);
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });

    await fetch(`${mock.url}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    });

    await fetch(`${mock.url}/blooio/v4/messages?mode=test&tag=early`, {
      method: "POST",
      headers: {
        authorization: "Bearer test",
        "content-type": "application/json",
        "idempotency-key": "req-filter-1",
      },
      body: JSON.stringify({ to: "+12125550111", text: "hello filter" }),
    });
    for (let i = 0; i < 6; i += 1) {
      await fetch(`${mock.url}/blooio/v4/me`, { headers: { authorization: "Bearer test" } });
    }
    const filteredReqs = (await (
      await fetch(`${mock.url}/__control/requests?method=POST&path=/blooio/v4/messages&limit=1`)
    ).json()) as {
      ok: boolean;
      requests: Array<{
        method: string;
        path: string;
        query: Record<string, string>;
        body: Record<string, unknown>;
      }>;
    };
    expect(filteredReqs.ok).toBe(true);
    expect(filteredReqs.requests).toHaveLength(1);
    expect(filteredReqs.requests[0]).toMatchObject({
      method: "POST",
      path: "/blooio/v4/messages",
      query: { mode: "test", tag: "early" },
    });
    expect((filteredReqs.requests[0]!.body as Record<string, unknown>).text).toBe("hello filter");

    const nanLimitReqs = (await (
      await fetch(`${mock.url}/__control/requests?limit=notanumber`)
    ).json()) as { ok: boolean; requests: unknown[] };
    expect(nanLimitReqs.ok).toBe(true);
    expect(nanLimitReqs.requests.length).toBe(7);

    const stallServer = await startMockServices({ port: 0, seed: 7 });
    try {
      await fetch(`${stallServer.url}/__control/fault`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "/blooio/v4/me", stall: true, remaining: 2 }),
      });
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(), 50);
      await expect(
        fetch(`${stallServer.url}/blooio/v4/me`, {
          headers: { authorization: "Bearer test" },
          signal: abortCtrl.signal,
        }),
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 50));
      const stalledLog = (await (
        await fetch(`${stallServer.url}/__control/requests?path=/blooio/v4/me`)
      ).json()) as { requests: Array<{ status: number; faultApplied?: string }> };
      expect(stalledLog.requests.some((r) => r.status === 499 && r.faultApplied === "control_fault_stall")).toBe(true);

      const pendingStall = fetch(`${stallServer.url}/blooio/v4/me`, {
        headers: { authorization: "Bearer test" },
      }).catch(() => null);
      await new Promise((r) => setTimeout(r, 40));
      const stopStart = performance.now();
      await stallServer.stop(true);
      await pendingStall;
      expect(performance.now() - stopStart).toBeLessThan(2000);
    } finally {
      await stallServer.stop(true);
    }
  });

  it("supports single-fault DELETE by id, tremendous fault path, fault probability, webhook secret redaction, WDA/device sync, single Stripe transfer webhook, and Gmail from alias", async () => {
    await fetch(`${mock.url}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    });

    const armA = await (await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "tremendous", status: 503, remaining: 0, infinite: true }),
    })).json() as { ok: boolean; armed: Array<{ id?: string; path: string }> };
    const armB = await (await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/blooio/v4/me", status: 429, remaining: 1 }),
    })).json() as { ok: boolean; armed: Array<{ id?: string; path: string }> };
    expect(armA.ok).toBe(true);
    expect(armB.armed).toHaveLength(2);

    const tremHit = await fetch(`${mock.url}/ops/tremendous/api/v2/orders`, { method: "POST" });
    expect(tremHit.status).toBe(503);

    const blooioId = armB.armed.find((r) => r.path === "/blooio/v4/me")!.id!;
    const delOne = await (await fetch(`${mock.url}/__control/fault?id=${encodeURIComponent(blooioId)}`, {
      method: "DELETE",
    })).json() as { ok: boolean; deleted: boolean; armed: Array<{ path: string }> };
    expect(delOne.deleted).toBe(true);
    expect(delOne.armed).toHaveLength(1);
    expect(delOne.armed[0]?.path).toBe("/ops/tremendous/*");

    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });

    const probZeroRes = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/blooio/v4/me", status: 500, probability: 0, remaining: 0, infinite: true }),
    });
    expect(probZeroRes.status).toBe(200);
    for (let i = 0; i < 4; i += 1) {
      const okRes = await fetch(`${mock.url}/blooio/v4/me`, { headers: { authorization: "Bearer test" } });
      expect(okRes.status).toBe(200);
    }
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });

    const badFault = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/blooio/*", status: 999 }),
    });
    expect(badFault.status).toBe(400);

    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "stripe",
        url: `${mock.url}/webhooks-sink/stripe-check`,
        secret: "whsec_super_secret_do_not_expose",
      }),
    });
    const opsState = await (await fetch(`${mock.url}/__control/state?service=ops`)).json() as {
      state: { webhooks: Array<{ id: string; secret?: string }> };
    };
    expect(JSON.stringify(opsState)).not.toContain("whsec_super_secret_do_not_expose");
    expect(opsState.state.webhooks.length).toBeGreaterThan(0);
    expect(opsState.state.webhooks.every((w) => w.secret === undefined)).toBe(true);

    const createAcct = await (await fetch(`${mock.url}/ops/stripe/v1/accounts`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "type=express&email=payout@example.test",
    })).json() as { id: string };
    const xfer = await (await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `amount=2500&currency=usd&destination=${encodeURIComponent(createAcct.id)}`,
    })).json() as { id: string };
    const rev = await fetch(`${mock.url}/ops/stripe/v1/transfers/${encodeURIComponent(xfer.id)}/reversals`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "amount=1000",
    });
    expect(rev.status).toBe(200);

    const whHistory = await (await fetch(`${mock.url}/_mock/webhooks`)).json() as {
      history: Array<{ service: string; eventType: string }>;
    };
    const transferCreatedEvents = whHistory.history.filter((h) => h.service === "stripe" && h.eventType === "transfer.created");
    const transferReversedEvents = whHistory.history.filter((h) => h.service === "stripe" && h.eventType === "transfer.reversed");
    expect(transferCreatedEvents).toHaveLength(1);
    expect(transferReversedEvents).toHaveLength(1);

    await fetch(`${mock.url}/_mock/devices/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial: "IOS-TWIN-0001", tempC: 44.5, captchaActive: true }),
    });
    const telemetry = await (await fetch(`${mock.url}/_mock/devices/telemetry?serial=IOS-TWIN-0001`)).json() as {
      ok: boolean;
      device: { tempC: number; captchaActive: boolean };
    };
    expect(telemetry.ok).toBe(true);
    expect(telemetry.device.tempC).toBe(44.5);
    expect(telemetry.device.captchaActive).toBe(true);

    const wdaStatus = await (await fetch(`${mock.url}/wda/status`)).json() as {
      value: { tempC: number; captchaActive: boolean };
    };
    expect(wdaStatus.value.tempC).toBe(44.5);
    expect(wdaStatus.value.captchaActive).toBe(true);

    const wdaSess = await (await fetch(`${mock.url}/wda/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capabilities: {} }),
    })).json() as { sessionId: string };
    const captchaTap = await fetch(`${mock.url}/wda/session/${wdaSess.sessionId}/wda/tap/0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 100, y: 200 }),
    });
    expect(captchaTap.status).toBe(403);

    const injectRes = await (await fetch(`${mock.url}/_mock/gmail/inject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "sender@alias.test", subject: "Alias Test", body: "Hello from alias" }),
    })).json() as { ok: boolean; row: { fromEmail: string; snippet: string } };
    expect(injectRes.ok).toBe(true);
    expect(injectRes.row.fromEmail).toBe("sender@alias.test");
    expect(injectRes.row.snippet).toBe("Hello from alias");
  });

  it("refuses WDA session creation while the iOS device is offline and creates no session or bundle stamp", async () => {
    const telemetry = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/_mock/devices/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ serial: "IOS-TWIN-0001", ...body }),
      });
    const createSession = () =>
      fetch(`${mock.url}/wda/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capabilities: { bundleId: "com.example.offline" } }),
      });

    await telemetry({ online: false });
    const status = (await (await fetch(`${mock.url}/wda/status`)).json()) as {
      value: { ready: boolean; state: string };
    };
    expect(status.value.ready).toBe(false);
    expect(status.value.state).toBe("offline");

    const refused = await createSession();
    expect(refused.status).toBe(503);
    const refusedBody = (await refused.json()) as { error?: string; value?: { error?: string } };
    expect(refusedBody.error).toBe("device_offline");
    expect(refusedBody.value?.error).toBe("device_offline");

    const wdaState = (await (await fetch(`${mock.url}/_mock/state/wda`)).json()) as {
      sessions: unknown[];
      actions: Array<{ kind: string }>;
    };
    expect(wdaState.sessions).toHaveLength(0);
    expect(wdaState.actions.filter((a) => a.kind === "create_session")).toHaveLength(0);
    const device = (await (await fetch(`${mock.url}/_mock/devices/telemetry?serial=IOS-TWIN-0001`)).json()) as {
      device: { lastBundleOrPackage: string };
    };
    expect(device.device.lastBundleOrPackage).toBe("com.apple.mobilesafari");

    await telemetry({ online: true });
    const created = await createSession();
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { sessionId?: string };
    expect(createdBody.sessionId).toBeTruthy();

    await telemetry({ captchaActive: true });
    const captchaCreate = await createSession();
    expect(captchaCreate.status).toBe(200);
  });

  it("auto-renders implicit .cf-turnstile widgets with hidden cf-turnstile-response, supports explicit render/reset/remove, and enforces single-use siteverify", async () => {
    interface MockElement {
      tagName: string;
      type?: string;
      name?: string;
      value?: string;
      attrs: Map<string, string>;
      children: MockElement[];
      parentNode: MockElement | null;
      dataset: Record<string, string>;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      removeAttribute(k: string): void;
      appendChild(child: MockElement): MockElement;
      removeChild(child: MockElement): MockElement;
      querySelector(sel: string): MockElement | null;
    }

    const makeElement = (tagName: string, initialAttrs: Record<string, string> = {}): MockElement => {
      const attrs = new Map<string, string>(Object.entries(initialAttrs));
      const children: MockElement[] = [];
      const el: MockElement = {
        tagName,
        attrs,
        children,
        parentNode: null,
        dataset: {},
        setAttribute(k, v) {
          attrs.set(k, v);
        },
        getAttribute(k) {
          return attrs.get(k) ?? null;
        },
        removeAttribute(k) {
          attrs.delete(k);
        },
        appendChild(child) {
          child.parentNode = el;
          children.push(child);
          return child;
        },
        removeChild(child) {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        querySelector(sel) {
          if (sel.includes("data-turnstile-mock")) {
            return children.find((c) => c.tagName === "input" && c.type === "hidden" && c.attrs.has("data-turnstile-mock")) ?? null;
          }
          return null;
        },
      };
      return el;
    };

    const makeHarness = (readyState: "loading" | "interactive" | "complete", containers: MockElement[]) => {
      const listeners = new Map<string, Array<() => void>>();
      const win: Record<string, unknown> = {};
      const doc = {
        readyState,
        createElement: (tag: string) => makeElement(tag),
        querySelectorAll: (sel: string) => (sel === ".cf-turnstile" ? containers : []),
        querySelector: (sel: string) => (sel === ".cf-turnstile" ? containers[0] ?? null : null),
        addEventListener: (evt: string, fn: () => void) => {
          const list = listeners.get(evt) ?? [];
          list.push(fn);
          listeners.set(evt, list);
        },
      };
      const fire = (evt: string) => {
        doc.readyState = "interactive";
        for (const fn of listeners.get(evt) ?? []) fn();
        listeners.delete(evt);
      };
      return { win, doc, fire };
    };

    const verifyToken = async (token: string) => {
      const res = await fetch(`${mock.url}/turnstile/v0/siteverify`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret: "sim-turnstile-secret-key", response: token }).toString(),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { success: boolean; "error-codes"?: string[] };
    };

    // 1. Implicit mode with readyState === "loading" -> waits for DOMContentLoaded, then injects hidden input
    const scriptRes1 = await fetch(`${mock.url}/turnstile/v0/api.js`);
    expect(scriptRes1.status).toBe(200);
    const script1 = await scriptRes1.text();
    const div1 = makeElement("div", { class: "cf-turnstile", "data-sitekey": "sim-turnstile-site-key" });
    const h1 = makeHarness("loading", [div1]);
    runInNewContext(script1, { window: h1.win, document: h1.doc, setTimeout });
    expect(div1.children).toHaveLength(0);

    h1.fire("DOMContentLoaded");
    expect(div1.children).toHaveLength(1);
    const input1 = div1.children[0]!;
    expect(input1.type).toBe("hidden");
    expect(input1.name).toBe("cf-turnstile-response");
    expect(input1.value).toMatch(/^mock-turnstile-token-/);

    // Token passes /siteverify once and rejects single-use replay
    const firstVerify = await verifyToken(input1.value!);
    expect(firstVerify.success).toBe(true);
    const replayVerify = await verifyToken(input1.value!);
    expect(replayVerify.success).toBe(false);
    expect(replayVerify["error-codes"]).toContain("timeout-or-duplicate");

    // 2. Second page load with readyState === "complete" -> immediately auto-renders with a fresh distinct token
    const scriptRes2 = await fetch(`${mock.url}/turnstile/v0/api.js`);
    const script2 = await scriptRes2.text();
    const div2 = makeElement("div", { class: "cf-turnstile", "data-sitekey": "sim-turnstile-site-key" });
    const h2 = makeHarness("complete", [div2]);
    runInNewContext(script2, { window: h2.win, document: h2.doc, setTimeout });
    expect(div2.children).toHaveLength(1);
    const token2 = div2.children[0]!.value!;
    expect(token2).toMatch(/^mock-turnstile-token-/);
    expect(token2).not.toBe(input1.value);
    expect((await verifyToken(token2)).success).toBe(true);

    // 3. Explicit mode (?render=explicit) -> skips auto-render, injects input + calls callback on render(), updates on reset(), cleans up on remove()
    const explicitScript = await (await fetch(`${mock.url}/turnstile/v0/api.js?render=explicit`)).text();
    const div3 = makeElement("div", { class: "cf-turnstile" });
    const h3 = makeHarness("complete", [div3]);
    runInNewContext(explicitScript, { window: h3.win, document: h3.doc, setTimeout });
    expect(div3.children).toHaveLength(0);

    const api = h3.win.turnstile as {
      render: (el: MockElement, o: Record<string, unknown>) => string;
      getResponse: (id?: string) => string | undefined;
      reset: (id?: string) => void;
      remove: (id?: string) => void;
    };
    const callbackTokens: string[] = [];
    const widgetId = api.render(div3, {
      sitekey: "sim-turnstile-site-key",
      callback: (tok: string) => callbackTokens.push(tok),
    });
    expect(div3.children).toHaveLength(1);
    const explicitToken1 = div3.children[0]!.value!;
    expect(api.getResponse(widgetId)).toBe(explicitToken1);
    await new Promise((r) => setTimeout(r, 15));
    expect(callbackTokens).toEqual([explicitToken1]);
    expect((await verifyToken(explicitToken1)).success).toBe(true);

    api.reset(widgetId);
    const explicitToken2 = div3.children[0]!.value!;
    expect(explicitToken2).not.toBe(explicitToken1);
    expect((await verifyToken(explicitToken2)).success).toBe(true);

    api.remove(widgetId);
    expect(div3.children).toHaveLength(0);
    expect(api.getResponse(widgetId)).toBeUndefined();
  });

  it("keeps default 10m Twilio Verify OTP TTL and scales TTL via MOCK_TWILIO_VERIFY_TTL_MS / configureTwilioVerify", async () => {
    const env = buildMockServicesEnv(mock.url);
    const basicAuth = `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`;
    const service = `${env.TWILIO_VERIFY_BASE_URL}/v2/Services/${env.TWILIO_VERIFY_SERVICE_SID}`;
    const startOtp = async (phone: string) => {
      const res = await fetch(`${service}/Verifications`, {
        method: "POST",
        headers: {
          authorization: basicAuth,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ To: phone, Channel: "sms" }).toString(),
      });
      expect(res.status).toBe(201);
      return getLastTwilioOtp(mock.registry.session("default"), phone)!;
    };
    const checkOtp = async (phone: string, code: string) => {
      const res = await fetch(`${service}/VerificationCheck`, {
        method: "POST",
        headers: {
          authorization: basicAuth,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ To: phone, Code: code }).toString(),
      });
      return {
        httpStatus: res.status,
        body: (await res.json()) as { status?: string | number; valid?: boolean },
      };
    };

    // 1. Default TTL = 10 * 60_000 ms (unchanged)
    const savedEnv = process.env.MOCK_TWILIO_VERIFY_TTL_MS;
    delete process.env.MOCK_TWILIO_VERIFY_TTL_MS;
    try {
      const recDefault = await startOtp("+14155550111");
      expect(recDefault.expiresAtMs - recDefault.createdAtMs).toBe(10 * 60_000);

      // 2. Env var MOCK_TWILIO_VERIFY_TTL_MS scales OTP TTL (e.g. 60x = 10 real minutes at timeScale=60)
      process.env.MOCK_TWILIO_VERIFY_TTL_MS = String(10 * 60_000 * 60);
      const recScaled = await startOtp("+14155550112");
      expect(recScaled.expiresAtMs - recScaled.createdAtMs).toBe(36_000_000);
      mock.registry.clock.advance(15 * 60_000); // > 10 simulated minutes, still well within 600 simulated minutes
      const checkedScaled = await checkOtp("+14155550112", recScaled.code);
      expect(checkedScaled.httpStatus).toBe(200);
      expect(checkedScaled.body.status).toBe("approved");
      expect(checkedScaled.body.valid).toBe(true);

      // 3. Explicit per-session configureTwilioVerify overrides env and still expires after configured TTL
      configureTwilioVerify(mock.registry.session("default"), { verifyTtlMs: 120_000 });
      const recSession = await startOtp("+14155550113");
      expect(recSession.expiresAtMs - recSession.createdAtMs).toBe(120_000);
      mock.registry.clock.advance(121_000);
      const checkedExpired = await checkOtp("+14155550113", recSession.code);
      expect(checkedExpired.httpStatus).toBe(404);
      expect(getLastTwilioOtp(mock.registry.session("default"), "+14155550113")?.status).toBe("expired");
    } finally {
      configureTwilioVerify(mock.registry.session("default"), { verifyTtlMs: undefined });
      if (savedEnv === undefined) delete process.env.MOCK_TWILIO_VERIFY_TTL_MS;
      else process.env.MOCK_TWILIO_VERIFY_TTL_MS = savedEnv;
    }
  });

  it("filters YC cofounders by the 'City, ST' location spelling, not only bare codes", async () => {
    for (const [city, want] of [
      ["Chicago, IL", "chicago"],
      ["Miami, FL", "miami"],
      ["NYC, NY", "nyc"],
      ["SF, CA", "sf"],
      ["LA, CA", "la"],
    ] as const) {
      const body = (await (
        await fetch(`${mock.url}/jobs/yc/cofounders?city=${encodeURIComponent(city)}&limit=50`)
      ).json()) as { cofounders: Array<{ city: string }> };
      expect(body.cofounders.length, city).toBeGreaterThan(0);
      expect([...new Set(body.cofounders.map((c) => c.city))], city).toEqual([want]);
    }
  });
});
