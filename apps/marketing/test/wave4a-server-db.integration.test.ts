import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { signBlooioPayload, SIGNATURE_HEADER as BLOOIO_SIGNATURE_HEADER } from "../../../packages/blooio/src/blooio/webhook.ts";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../../packages/db/dev-pg.ts";
import { startMockServices, type MockServicesServer } from "../../../packages/mock-services/src/index.ts";
import { CrowdsourcingEngine } from "../src/crowdsourcing.ts";
import { createIntakeBridge } from "../src/intake-bridge.ts";
import { createMarketingServer } from "../src/server.ts";
import { createPaidAdapterRegistry } from "../src/adapters/paid.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import {
  assertNotCraigslistOutbound,
  buildPlatformDraft,
  CANONICAL_OUTREACH_PLATFORMS,
  dispatchPlatformTouch,
} from "../src/platform-playbooks.ts";
import { MemoryMarketingStore, PgMarketingStore } from "../src/store.ts";

function signHmacHex(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function signTwilioForm(authToken: string, url: string, params: Record<string, string>): string {
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => `${k}${params[k] ?? ""}`)
      .join("");
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

describe("Wave 4A Marketing Server, Persistence, Webhooks, Adapters & Copy Hygiene", () => {
  let mockServer: MockServicesServer;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  let clock: SimClock;
  let campaignId: string;
  let authHeaders: Record<string, string>;

  const webhookSecret = "wave4a-webhook-secret-32bytes-test";
  const stripeSecret = "whsec_wave4a_stripe_secret_32bytes";
  const twilioToken = "wave4a-twilio-auth-token-32bytes";
  const blooioSecret = "wave4a-blooio-webhook-secret-32bytes";
  const sendgridSecret = "wave4a-sendgrid-webhook-secret-32bytes";

  const forwardedStops: Array<{ phone?: string; platformPhoneHash?: string; reason: string }> = [];

  beforeAll(async () => {
    clock = new SimClock(Date.parse("2026-12-03T18:00:00Z"));
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 404 });
    store = new MemoryMarketingStore({ clock, hashKey: "wave4a-hash-key-32bytes" });

    const seededCampaign = await store.createCampaign({
      slug: "wave4a-nyc-main",
      name: "Wave 4A NYC Launch",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    campaignId = seededCampaign.id;

    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "wave4a-bearer-token",
      bridge: {
        checkContactFence: () =>
          Promise.resolve({
            allowed: true,
            banned: false,
            globallyStopped: false,
            knownMinor: false,
            recycledHold: false,
            source: "platform_pg" as const,
          }),
        forwardPlatformStop: (input) => {
          forwardedStops.push(input);
          return Promise.resolve(true);
        },
        getDemandAndPressure: () => Promise.resolve([]),
        getSupplyDemandK5: () =>
          Promise.resolve({
            capturedAt: new Date(clock.now()).toISOString(),
            source: "platform_pg" as const,
            signals: [
              {
                city: "nyc",
                appId: "ntwrk",
                matchingEnabled: true,
                activeAdultBucket: 10,
                openReviewCount: 2,
                overdueReviewCount: 0,
                outboundWaitingCount: 1,
                lineRestricted: false,
                queuePressurePaused: false,
                closedVenueCount: 0,
              },
              {
                city: "sf",
                appId: "slop",
                matchingEnabled: true,
                activeAdultBucket: 3,
                openReviewCount: 0,
                overdueReviewCount: 0,
                outboundWaitingCount: 0,
                lineRestricted: false,
                queuePressurePaused: false,
                closedVenueCount: 0,
              },
            ],
            anyQueuePressurePaused: false,
            anyLineRestricted: false,
          }),
        shouldThrottleIntake: () => Promise.resolve({ paused: false }),
        getVenueClosureSignals: () => Promise.resolve([]),
        recordOperationalCost: () => Promise.resolve(true),
        recordCostLedgerEntry: () => Promise.resolve(true),
        ping: () => Promise.resolve({ ok: true, mode: "platform_pg", bridgeFunctionsPresent: true }),
      },
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
        MARKETING_WEBHOOK_SECRET: webhookSecret,
        RESEND_WEBHOOK_SECRET: webhookSecret,
        SENDGRID_WEBHOOK_SECRET: sendgridSecret,
        STRIPE_WEBHOOK_SECRET: stripeSecret,
        TWILIO_AUTH_TOKEN: twilioToken,
        BLOOIO_WEBHOOK_SECRET: blooioSecret,
        TREMENDOUS_WEBHOOK_SECRET: webhookSecret,
        RENTAHUMAN_WEBHOOK_SECRET: webhookSecret,
        DUB_WEBHOOK_SECRET: webhookSecret,
        LUMA_WEBHOOK_SECRET: webhookSecret,
        PLATFORM_HASH_KEY: "wave4a-hash-key-32bytes",
        MARKETING_UNSUBSCRIBE_SECRET: "wave4a-unsub-secret-32bytes",
      },
    });
    authHeaders = {
      authorization: `Bearer ${server.token}`,
      "content-type": "application/json",
    };
  });

  afterAll(async () => {
    await server.stop();
    await mockServer.stop();
  });

  test("1. Privacy-safe Supply vs Demand (k >= 5) suppresses cells < 5 and exposes cells >= 5", async () => {
    const res = await fetch(`${server.url}/api/analytics/supply-demand`, { headers: authHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kMin: number;
      supplyDemandCells: Array<{
        city: string;
        lane: string;
        supply: number | null;
        demand: number | null;
        suppressed: boolean;
      }>;
    };
    expect(body.kMin).toBe(5);
    const nycCell = body.supplyDemandCells.find((c) => c.city === "nyc" && c.lane === "ntwrk");
    expect(nycCell).toEqual({
      city: "nyc",
      lane: "ntwrk",
      supply: 10,
      demand: 13,
      suppressed: false,
    });
    const sfCell = body.supplyDemandCells.find((c) => c.city === "sf" && c.lane === "slop");
    expect(sfCell).toEqual({
      city: "sf",
      lane: "slop",
      supply: null,
      demand: null,
      suppressed: true,
    });

    const overviewRes = await fetch(`${server.url}/api/analytics/overview`, { headers: authHeaders });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as { supplyDemandCells: unknown[]; safetyViolations: number };
    expect(Array.isArray(overview.supplyDemandCells)).toBe(true);
    expect(typeof overview.safetyViolations).toBe("number");
  });

  test("2. 6-digit DTMF PIN + Twilio Voice callback dispatch + rejects 4-digit PIN", async () => {
    const dealRes = await fetch(`${server.url}/api/bd`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        city: "nyc",
        venueName: "Wave4A Espresso Bar",
        vertical: "friends",
        businessPhone: "+12125550144",
      }),
    });
    expect(dealRes.status).toBe(201);
    const { deal } = (await dealRes.json()) as { deal: { id: string } };

    const issueRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ businessPhone: "+12125550144" }),
    });
    expect(issueRes.status).toBe(200);
    const issued = (await issueRes.json()) as {
      expectedPin: string;
      voiceCall?: { ok: boolean; mode: string; provider: string };
    };
    expect(issued.expectedPin).toMatch(/^\d{6}$/);
    expect(Number(issued.expectedPin)).toBeGreaterThanOrEqual(100_000);
    expect(Number(issued.expectedPin)).toBeLessThanOrEqual(999_999);
    expect(issued.voiceCall).toMatchObject({ ok: true, mode: "live", provider: "twilio" });

    // Reject 4-digit PIN
    const badPinRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ pin: "1234" }),
    });
    expect(badPinRes.status).toBe(400);

    // Verify valid 6-digit PIN
    const okPinRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ pin: issued.expectedPin }),
    });
    expect(okPinRes.status).toBe(200);
    expect(await okPinRes.json()).toMatchObject({
      verified: true,
      deal: { phoneCallbackVerified: true },
    });
  });

  test("3. Webhooks: SendGrid timestamped HMAC, nested Luma/Dub data.*, and 5 new inbound webhooks", async () => {
    // SendGrid timestamped HMAC
    const sgBody = JSON.stringify([{ event: "delivered", email: "member@example.com", sg_message_id: "sg-1" }]);
    const sgTs = String(Math.floor(clock.now() / 1000));
    const sgSig = createHmac("sha256", sendgridSecret).update(`${sgTs}${sgBody}`, "utf8").digest("base64");
    const sgOk = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-twilio-email-event-webhook-timestamp": sgTs,
        "x-twilio-email-event-webhook-signature": sgSig,
      },
      body: sgBody,
    });
    expect(sgOk.status).toBe(200);
    const sgBad = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-twilio-email-event-webhook-timestamp": sgTs,
        "x-twilio-email-event-webhook-signature": "invalid-sig",
      },
      body: sgBody,
    });
    expect(sgBad.status).toBe(401);

    // Nested Dub data.link.key
    const qrRes = await fetch(`${server.url}/api/qr-batches`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        city: "nyc",
        batchCode: "NYC-W4A-QR01",
        destinationUrl: "https://ntwrk.party/?ref=w4a",
      }),
    });
    expect(qrRes.status).toBe(201);
    const qrData = (await qrRes.json()) as { batch: { dubLinkId: string | null }; dubReceipt?: { ok: boolean; mode: string } };
    expect(qrData.dubReceipt).toMatchObject({ ok: true, mode: "live" });
    expect(qrData.batch.dubLinkId).toBeTruthy();

    const dubRaw = JSON.stringify({
      event: "link.clicked",
      data: { link: { key: "NYC-W4A-QR01" }, click: { id: "clk_w4a_1", city: "nyc" } },
    });
    const dubRes = await fetch(`${server.url}/api/webhooks/dub`, {
      method: "POST",
      headers: { "content-type": "application/json", "dub-signature": signHmacHex(webhookSecret, dubRaw) },
      body: dubRaw,
    });
    expect(dubRes.status).toBe(200);
    expect(await dubRes.json()).toMatchObject({ ok: true, batchCode: "NYC-W4A-QR01" });

    // Nested Luma data.event_api_id & data.api_id
    const lumaRaw = JSON.stringify({
      type: "guest.registered",
      data: { api_id: "gst_w4a_1", event_api_id: "evt_w4a_1", city: "nyc", appId: "friends" },
    });
    const lumaRes = await fetch(`${server.url}/api/webhooks/luma`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-luma-signature": signHmacHex(webhookSecret, lumaRaw) },
      body: lumaRaw,
    });
    expect(lumaRes.status).toBe(200);
    expect(await lumaRes.json()).toMatchObject({ ok: true, eventId: "evt_w4a_1", guestId: "gst_w4a_1" });

    // 1. Twilio form-urlencoded STOP webhook with X-Twilio-Signature
    const twilioUrl = `${server.url}/api/webhooks/twilio`;
    const twilioParams = { From: "+12125550191", Body: "STOP", MessageSid: "SM_W4A_1" };
    const twilioSig = signTwilioForm(twilioToken, twilioUrl, twilioParams);
    const twilioOk = await fetch(twilioUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilioSig,
      },
      body: new URLSearchParams(twilioParams).toString(),
    });
    expect(twilioOk.status).toBe(200);
    expect(await twilioOk.json()).toMatchObject({ ok: true, isStop: true, platformSuppression: "recorded" });
    const twilioBad = await fetch(twilioUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "bad" },
      body: new URLSearchParams(twilioParams).toString(),
    });
    expect(twilioBad.status).toBe(401);

    // 2. Blooio signed STOP webhook
    const blooioRaw = JSON.stringify({
      event: "message.received",
      data: { id: "bl_w4a_1", from: "+12125550192", text: "STOP please" },
    });
    const blooioSig = signBlooioPayload(blooioSecret, blooioRaw, Math.floor(clock.now() / 1000));
    const blooioOk = await fetch(`${server.url}/api/webhooks/blooio`, {
      method: "POST",
      headers: { "content-type": "application/json", [BLOOIO_SIGNATURE_HEADER]: blooioSig },
      body: blooioRaw,
    });
    expect(blooioOk.status).toBe(200);
    expect(await blooioOk.json()).toMatchObject({ ok: true, isStop: true, platformSuppression: "recorded" });
    const blooioBad = await fetch(`${server.url}/api/webhooks/blooio`, {
      method: "POST",
      headers: { "content-type": "application/json", [BLOOIO_SIGNATURE_HEADER]: "t=1,v1=deadbeef" },
      body: blooioRaw,
    });
    expect(blooioBad.status).toBe(401);

    // 3. Stripe signed webhook
    const stripeRaw = JSON.stringify({
      type: "transfer.created",
      data: { object: { id: "tr_w4a_1", status: "paid", amount: 5000 } },
    });
    const stripeTs = Math.floor(clock.now() / 1000);
    const stripeSig = `t=${stripeTs},v1=${createHmac("sha256", stripeSecret).update(`${stripeTs}.${stripeRaw}`, "utf8").digest("hex")}`;
    const stripeOk = await fetch(`${server.url}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": stripeSig },
      body: stripeRaw,
    });
    expect(stripeOk.status).toBe(200);
    expect(await stripeOk.json()).toMatchObject({ ok: true, provider: "stripe", objectId: "tr_w4a_1" });
    const stripeBad = await fetch(`${server.url}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": `t=${stripeTs},v1=0000` },
      body: stripeRaw,
    });
    expect(stripeBad.status).toBe(401);

    // 4. Tremendous signed webhook
    const tremRaw = JSON.stringify({
      event: "REWARDS.DELIVERED",
      payload: { resource: { id: "rwd_w4a_1" } },
    });
    const tremOk = await fetch(`${server.url}/api/webhooks/tremendous`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "tremendous-webhook-signature": signHmacHex(webhookSecret, tremRaw),
      },
      body: tremRaw,
    });
    expect(tremOk.status).toBe(200);
    expect(await tremOk.json()).toMatchObject({ ok: true, provider: "tremendous", rewardId: "rwd_w4a_1" });

    // 5. RentAHuman signed webhook
    const rahRaw = JSON.stringify({
      event: "bounty.proof_submitted",
      data: { bounty_id: "rah_w4a_1", status: "proof_submitted" },
    });
    const rahOk = await fetch(`${server.url}/api/webhooks/rentahuman`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-rentahuman-signature": signHmacHex(webhookSecret, rahRaw),
      },
      body: rahRaw,
    });
    expect(rahOk.status).toBe(200);
    expect(await rahOk.json()).toMatchObject({ ok: true, provider: "rentahuman", bountyId: "rah_w4a_1" });
  });

  test("4. Paid Ads routes (create/list/pause/resume/conversions) & wired Print/Bounties/Luma/Video/Discovery/AntiFraud routes", async () => {
    // Launch Meta + Google campaigns
    for (const platform of ["meta", "google", "reddit", "x"] as const) {
      const createRes = await fetch(`${server.url}/api/ads/campaigns`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          platform,
          appId: "ntwrk",
          city: "nyc",
          name: `Wave4A ${platform} launch`,
          dailyBudgetCents: 2500,
          destinationUrl: "https://ntwrk.party/nyc",
          campaignId,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { ok: boolean; campaign: { id: string; status: string } };
      expect(created.ok).toBe(true);

      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${created.campaign.id}/pause`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(200);
      expect(await pauseRes.json()).toMatchObject({ ok: true, campaign: { status: "paused" } });

      const resumeRes = await fetch(`${server.url}/api/ads/campaigns/${created.campaign.id}/resume`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(resumeRes.status).toBe(200);
      expect(await resumeRes.json()).toMatchObject({ ok: true, campaign: { status: "active" } });
    }

    const listAdsRes = await fetch(`${server.url}/api/ads/campaigns`, { headers: authHeaders });
    expect(listAdsRes.status).toBe(200);
    const listedAds = (await listAdsRes.json()) as { campaigns: unknown[]; adapters: unknown[] };
    expect(listedAds.campaigns.length).toBeGreaterThanOrEqual(4);
    expect(listedAds.adapters.length).toBe(5);

    const convRes = await fetch(`${server.url}/api/ads/conversions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        platform: "google",
        eventName: "signup_verified",
        eventId: "conv-w4a-1",
        valueCents: 1500,
        gclid: "gclid_w4a_123",
      }),
    });
    expect(convRes.status).toBe(200);
    expect(await convRes.json()).toMatchObject({ ok: true });

    // Wired Print Fliers, RentAHuman Bounties, Luma Events
    const printRes = await fetch(`${server.url}/api/print/fliers`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        provider: "printful",
        quantity: 100,
        productSpec: "5x7 Matte Flier",
        artworkUrl: "https://ntwrk.party/flier.png",
        shipToName: "Ops Desk",
        shipToAddress: "100 Crosby St",
        shipToCity: "New York",
        shipToState: "NY",
        shipToPostalCode: "10012",
      }),
    });
    expect(printRes.status).toBe(201);
    expect(await printRes.json()).toMatchObject({ ok: true, receipt: { mode: "live" } });

    const bountyRes = await fetch(`${server.url}/api/bounties`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        title: "SoHo Cafe QR Drop",
        description: "Place 25 tabletop cards at partnered SoHo cafes.",
        city: "nyc",
        locationHint: "SoHo",
        budgetCents: 5000,
      }),
    });
    expect(bountyRes.status).toBe(201);
    expect(await bountyRes.json()).toMatchObject({ ok: true, receipt: { mode: "live" } });

    const lumaEventRes = await fetch(`${server.url}/api/events/luma`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        title: "West Village Founders Coffee",
        description: "Small 6-seat curated coffee morning.",
        startIso: "2026-12-10T15:00:00Z",
        city: "nyc",
        venueName: "Balthazar Cafe",
        capacity: 12,
      }),
    });
    expect(lumaEventRes.status).toBe(201);
    expect(await lumaEventRes.json()).toMatchObject({ ok: true, receipt: { mode: "live" } });

    // Video stage -> voice_render (media_video) & published (socialAdapters)
    const vidCreate = await fetch(`${server.url}/api/videos`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        title: "NYC Small Table Hook",
        videoUrl: "https://cdn.example/reel.mp4",
        platform: "tiktok",
        hook: "Why small local tables beat giant mixers #Ad",
        script: "Real adults in NYC are skipping giant mixers for quiet 6-person coffee tables via ntwrk.party #Ad",
        ftcDisclosed: true,
        stage: "script",
      }),
    });
    expect(vidCreate.status).toBe(201);
    const { asset } = (await vidCreate.json()) as { asset: { id: string } };
    const renderRes = await fetch(`${server.url}/api/videos/${asset.id}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ stage: "voice_render", personaId: "operator" }),
    });
    expect(renderRes.status).toBe(200);
    expect(await renderRes.json()).toMatchObject({
      asset: { stage: "voice_render", videoUrl: "https://cdn.example/reel.mp4" },
      mediaReceipt: { ok: true, mode: "live" },
    });
    const qaRes = await fetch(`${server.url}/api/videos/${asset.id}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ stage: "qa", personaId: "operator" }),
    });
    expect(qaRes.status).toBe(200);
    const pubRes = await fetch(`${server.url}/api/videos/${asset.id}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ stage: "published", personaId: "operator", qaApproved: true }),
    });
    expect(pubRes.status).toBe(200);
    expect(await pubRes.json()).toMatchObject({
      asset: { stage: "published" },
      publishReceipt: { ok: true, mode: "mock_http" },
    });

    // Discovery autoPersist: true
    const discRes = await fetch(`${server.url}/api/discovery`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        campaignId,
        includeSources: ["nyc_open_data"],
        limitPerSource: 2,
        autoPersist: true,
      }),
    });
    expect(discRes.status).toBe(200);
    const discBody = (await discRes.json()) as { leads: unknown[]; persistedCount: number };
    expect(discBody.leads.length).toBeGreaterThan(0);
    expect(discBody.persistedCount).toBe(discBody.leads.length);

    // AntiFraud Twilio Lookup integration
    const afRes = await fetch(`${server.url}/api/antifraud`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        personKey: "person-lookup-test-1",
        phoneE164: "+12125550155",
        vestingTier: 2,
        amountCents: 1000,
      }),
    });
    expect([201, 403]).toContain(afRes.status);
    const afBody = (await afRes.json()) as { phoneLookup?: { lookupExecuted: boolean } };
    expect(afBody.phoneLookup?.lookupExecuted).toBe(true);
  });

  test("5. Device resolve-takeover, Overview emergencyLockdown, Bandit metrics & real safetyViolations", async () => {
    const devRes = await fetch(`${server.url}/api/devices`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        label: "pixel-w4a-1",
        platform: "android",
        hostMachine: "mac-mini-1",
        serialOrUdid: "SER-W4A-001",
        status: "needs_takeover",
        batteryPct: 65,
        tempC: 31,
      }),
    });
    expect(devRes.status).toBe(201);
    const { device } = (await devRes.json()) as { device: { id: string } };

    const resolveRes = await fetch(`${server.url}/api/devices/${device.id}/resolve-takeover`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ resolution: "completed", note: "Solved challenge manually" }),
    });
    expect(resolveRes.status).toBe(200);
    expect(await resolveRes.json()).toMatchObject({
      ok: true,
      device: { id: device.id, status: "online", leaseHolder: null },
    });

    await store.acquireDeviceLease(device.id, "second-worker", 60_000);
    const replay = await fetch(`${server.url}/api/devices/${device.id}/resolve-takeover`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ resolution: "completed" }),
    });
    expect(await replay.json()).toMatchObject({ device: { status: "leased", leaseHolder: "second-worker" } });
    await store.releaseDeviceLease(device.id, "second-worker");

    // Bandit arm enrichment + lockdown flag
    await store.upsertBanditArm({
      campaignId,
      armKey: "w4a_arm_1",
      label: "W4A Arm",
      track: "organic_play",
      spendCents: 1500,
      signups: 3,
      stopEvents: 1,
      totalContacts: 20,
    });
    await store.setRiskDial(campaignId, "lockdown", false);

    const blocked = await fetch(`${server.url}/api/devices/${device.id}/action`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: { kind: "tap", x: 1, y: 1 }, dryRun: true, lockdown: false }),
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ executed: false, reason: "lockdown" });
    expect((await store.getDevice(device.id))?.dailyActionsUsed).toBe(0);
    const actions = await store.listOperatorAudit();
    expect(actions.filter(row => row.action === "device_takeover_resolved" && row.targetId === device.id)).toHaveLength(1);

    // Trigger underage safety violation
    const underageRes = await fetch(`${server.url}/api/humans`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        handleOrEmailHmac: "minor-w4a-test",
        displayLabel: "Underage Applicant",
        channel: "email",
        role: "creator",
        city: "nyc",
        lowestAge: 16,
      }),
    });
    expect(underageRes.status).toBe(403);

    const overviewRes = await fetch(`${server.url}/api/overview`, { headers: authHeaders });
    expect(overviewRes.status).toBe(200);
    const ov = (await overviewRes.json()) as {
      emergencyLockdown: boolean;
      safetyViolations: number;
      banditArms: Array<{
        armKey: string;
        cpaCents: number | null;
        stopRate: number;
        targetCpaCents: number;
        ftcFailCount: number;
      }>;
    };
    expect(ov.emergencyLockdown).toBe(true);
    expect(ov.safetyViolations).toBeGreaterThanOrEqual(1);
    const arm = ov.banditArms.find((a) => a.armKey === "w4a_arm_1");
    expect(arm).toMatchObject({
      cpaCents: 500,
      stopRate: 0.05,
      ftcFailCount: 0,
    });
    expect(arm?.targetCpaCents).toBeGreaterThan(0);

    // Restore balanced dial for subsequent tests
    await store.setRiskDial(campaignId, "balanced", true);
  });

  test("6. Crowdsourcing never fakes sent on unwired channels, plus external copy hygiene", async () => {
    const compliance = new MarketingComplianceRuntime({ clock });
    const env = { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url, MARKETING_LIVE_SEND: "1" };
    const paidAdapters = createPaidAdapterRegistry({ clock, env, store, compliance });
    const socialAdapters = new SocialAdapterRegistry({ env, clock, compliance });
    const engine = new CrowdsourcingEngine({
      store,
      clock,
      env,
      paidAdapters,
      socialAdapters,
      compliance,
    });

    const agent = await store.upsertAgent({
      personaId: "operator",
      displayName: "Ops Agent",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });
    const human = await store.upsertHuman({
      handleOrEmailHmac: "w4a-unwired-channel-human",
      displayLabel: "Venue Lead",
      channel: "venue",
      role: "venue",
      city: "nyc",
      lowestAge: 29,
    });
    await engine.queueOutreach({
      campaignId,
      agentId: agent.id,
      humanId: human.id,
      channel: "venue",
      tier: 1,
      bodyText: "Quick note about hosting a small 6-seat local coffee table.",
    });
    const dispatched = await engine.dispatchPendingOutreach(campaignId);
    expect(dispatched.sent).toBe(0);
    expect(dispatched.blockedPolicy).toBe(1);
    expect(dispatched.messages[0]?.status).toBe("blocked_policy");
    expect(dispatched.messages[0]?.externalRef).toBe("blocked_unwired:venue");

    // Copy hygiene: intake-bridge uses proper city name & omits SKILL.md for consumer apps
    const intake = createIntakeBridge({ store, clock, env });
    const sfConsumer = await intake.scoreAndRecordCandidate({
      campaignId,
      city: "sf",
      targetAppId: "friends",
      sourcePlatform: "luma",
      contactIdentifier: "sf-consumer-w4a@example.com",
      statedAge: 28,
      replyOrBioText: "Great coffee meetup in the Mission this Thursday at 7pm — confirmed!",
      verifiedWorkEmail: true,
      tier1PublicProof: true,
      attendedIrlEvent: true,
      confirmedTimeWithin24h: true,
      memberOrAnchorVouched: true,
      valueDelivered: true,
      explicitPositiveSignal: true,
    });
    const promotedConsumer = await intake.promoteCandidate(sfConsumer.candidate!.id, {
      recipientName: "Alex",
    });
    expect(promotedConsumer.allowed).toBe(true);
    expect(promotedConsumer.inviteText).toContain("San Francisco");
    expect(promotedConsumer.inviteText).not.toContain(" SF ");
    expect(promotedConsumer.inviteText).not.toContain("SKILL.md");

    const peonCandidate = await intake.scoreAndRecordCandidate({
      campaignId,
      city: "la",
      targetAppId: "peon",
      sourcePlatform: "linkedin",
      contactIdentifier: "la-builder-w4a@example.com",
      statedAge: 31,
      replyOrBioText: "Building distributed infra in LA, confirmed for Thursday at 6pm coffee.",
      verifiedWorkEmail: true,
      tier1PublicProof: true,
      attendedIrlEvent: true,
      confirmedTimeWithin24h: true,
      memberOrAnchorVouched: true,
      valueDelivered: true,
      explicitPositiveSignal: true,
    });
    const promotedPeon = await intake.promoteCandidate(peonCandidate.candidate!.id, {
      recipientName: "Sam",
    });
    expect(promotedPeon.allowed).toBe(true);
    expect(promotedPeon.inviteText).toContain("Los Angeles");
    expect(promotedPeon.inviteText).toContain("SKILL.md");

    // Copy hygiene: platform-playbooks removes "The Operator", "18+", and "zero strings"
    for (const platform of CANONICAL_OUTREACH_PLATFORMS) {
      const draft = buildPlatformDraft({
        platform,
        city: "nyc",
        recipientName: "Taylor",
        specificContext: "Brooklyn coffee roasters",
        peerSummary: "a Brooklyn ceramicist hosting Thursday morning espresso flights",
      });
      expect(draft.body).not.toContain("The Operator");
      expect(draft.body.toLowerCase()).not.toContain("zero strings");
      expect(draft.body).not.toContain("18+");
    }
  });

  test("8. Iter 6 Remediation B: fail-closed peerSummary, Craigslist zero-outbound guard, discovery autoPersist dedup & POST /api/playbooks/dispatch", async () => {
    // 1. Missing/blank/generic peerSummary fails closed on x, linkedin, luma
    for (const platform of ["x", "linkedin", "luma"] as const) {
      expect(() =>
        buildPlatformDraft({
          platform,
          city: "nyc",
          recipientName: "Jordan",
          specificContext: "distributed consensus engineering",
        }),
      ).toThrow(/peerSummary/i);
      expect(() =>
        buildPlatformDraft({
          platform,
          city: "nyc",
          recipientName: "Jordan",
          specificContext: "distributed consensus engineering",
          peerSummary: "a vetted local peer in SoHo",
        }),
      ).toThrow(/peerSummary/i);

      const draftHttp = await fetch(`${server.url}/api/playbooks/${platform}/draft`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          city: "nyc",
          recipientName: "Jordan",
          specificContext: "distributed consensus engineering",
        }),
      });
      expect(draftHttp.status).toBe(403);
      expect(await draftHttp.json()).toMatchObject({ code: "MISSING_PEER_SUMMARY" });
    }

    // 2. Craigslist zero-outbound guard codified directly in platform-playbooks & HTTP routes
    expect(() => assertNotCraigslistOutbound("craigslist", true)).toThrow(/Craigslist/i);
    expect(() =>
      buildPlatformDraft({
        platform: "craigslist" as unknown as "reddit",
        city: "nyc",
        recipientName: "Jordan",
        specificContext: "event staffing gig",
      }),
    ).toThrow(/Craigslist/i);
    await expect(
      dispatchPlatformTouch({
        store,
        clock,
        platform: "craigslist" as unknown as "reddit",
        city: "nyc",
        contactIdentifier: "reply-123@craigslist.org",
        interactionKind: "outreach_dm",
        bodyText: "Quick note about the gig.",
      }),
    ).rejects.toThrow(/Craigslist/i);

    const clDraftRes = await fetch(`${server.url}/api/playbooks/craigslist/draft`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        recipientName: "Jordan",
        specificContext: "event staffing gig",
      }),
    });
    expect(clDraftRes.status).toBe(403);
    expect(await clDraftRes.json()).toMatchObject({ code: "CRAIGSLIST_OUTBOUND_FORBIDDEN" });

    const clDispatchRes = await fetch(`${server.url}/api/playbooks/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        platform: "craigslist",
        city: "nyc",
        contactIdentifier: "reply-123@craigslist.org",
        bodyText: "Quick note about the gig.",
      }),
    });
    expect(clDispatchRes.status).toBe(403);
    expect(await clDispatchRes.json()).toMatchObject({ code: "CRAIGSLIST_OUTBOUND_FORBIDDEN" });

    // 3. Repeat POST /api/discovery autoPersist: true deduplicates existing BD deals, VIPs, and humans
    const dealsBefore = (await store.listBdDeals({ city: "nyc", limit: 1000 })).length;
    const vipsBefore = (await store.listVipProspects({ city: "nyc", limit: 1000 })).length;
    const humansBefore = (await store.listHumans({ city: "nyc", limit: 1000 })).length;

    const firstRun = await fetch(`${server.url}/api/discovery`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        campaignId,
        includeSources: ["nyc_open_data"],
        limitPerSource: 3,
        autoPersist: true,
      }),
    });
    expect(firstRun.status).toBe(200);
    const firstBody = (await firstRun.json()) as {
      leads: unknown[];
      persistedCount: number;
      deduplicatedCount: number;
    };
    const dealsAfter1 = (await store.listBdDeals({ city: "nyc", limit: 1000 })).length;
    const vipsAfter1 = (await store.listVipProspects({ city: "nyc", limit: 1000 })).length;
    const humansAfter1 = (await store.listHumans({ city: "nyc", limit: 1000 })).length;
    expect(firstBody.leads.length).toBeGreaterThan(0);
    expect(firstBody.persistedCount + firstBody.deduplicatedCount).toBe(firstBody.leads.length);
    expect(dealsAfter1 - dealsBefore + (vipsAfter1 - vipsBefore) + (humansAfter1 - humansBefore)).toBe(
      firstBody.persistedCount,
    );

    const secondRun = await fetch(`${server.url}/api/discovery`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        campaignId,
        includeSources: ["nyc_open_data"],
        limitPerSource: 3,
        autoPersist: true,
      }),
    });
    expect(secondRun.status).toBe(200);
    const secondBody = (await secondRun.json()) as {
      leads: unknown[];
      persistedCount: number;
      deduplicatedCount: number;
    };
    expect(secondBody.persistedCount).toBe(0);
    expect(secondBody.deduplicatedCount).toBe(secondBody.leads.length);
    expect((await store.listBdDeals({ city: "nyc", limit: 1000 })).length).toBe(dealsAfter1);
    expect((await store.listVipProspects({ city: "nyc", limit: 1000 })).length).toBe(vipsAfter1);
    expect((await store.listHumans({ city: "nyc", limit: 1000 })).length).toBe(humansAfter1);

    // 4. POST /api/playbooks/dispatch enforces fail-closed peerSummary and dispatches valid drafts
    const missingPeerDispatch = await fetch(`${server.url}/api/playbooks/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        platform: "x",
        city: "nyc",
        campaignId,
        contactIdentifier: "@builder_missing_peer",
        recipientName: "Casey",
        specificContext: "your thread on Postgres MVCC tuning",
        interactionKind: "public_reply",
      }),
    });
    expect(missingPeerDispatch.status).toBe(403);
    expect(await missingPeerDispatch.json()).toMatchObject({ code: "MISSING_PEER_SUMMARY" });

    const validDispatch = await fetch(`${server.url}/api/playbooks/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        platform: "x",
        city: "nyc",
        campaignId,
        contactIdentifier: "@builder_valid_peer",
        recipientName: "Casey",
        specificContext: "your thread on Postgres MVCC tuning",
        peerSummary: "a storage kernel engineer in Brooklyn building Raft-backed ledgers",
        interactionKind: "public_reply",
        dryRun: false,
      }),
    });
    expect(validDispatch.status).toBe(200);
    expect(await validDispatch.json()).toMatchObject({
      ok: true,
      allowed: true,
      interaction: { platform: "x", outcome: "sent" },
    });
  });

  test("7. PgMarketingStore persists analytics_rollups, trajectory_manifests, ad_campaigns & device takeover resolution across restarts", async () => {
    const pgAvailable =
      ["16", "17", "18"].some((v) => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
      Boolean(findExecutable("pg_ctl"));
    if (!pgAvailable) return;
    const pgUser = process.env.USER ?? "postgres";
    const adminUrl = `postgres://${encodeURIComponent(pgUser)}@localhost:${DEV_PG_PORT}/postgres`;
    const dbName = `network_mkt_w4a_${process.pid}`;
    const dbUrl = await cloneTestDb(dbName);
    const sql = new SQL({ url: dbUrl, max: 4 });
    try {
      const pgStore1 = new PgMarketingStore(sql, { clock, hashKey: "wave4a-pg-key" });
      await pgStore1.upsertAnalyticsRollup({
        rollupKey: "w4a:test:rollup",
        rollupKind: "funnel",
        city: "nyc",
        appId: "ntwrk",
        metrics: { visits: 42, signups: 7 },
      });
      await pgStore1.upsertTrajectoryManifest({
        traceId: "trace-w4a-persist-1",
        appId: "marketing",
        kind: "agent_turn",
        entityId: "agent-1",
        status: "ok",
        startedAt: clock.now(),
        endedAt: clock.now() + 250,
        spanCount: 3,
        flags: ["clean"],
        manifest: { traceId: "trace-w4a-persist-1", durationMs: 250 },
      });
      const ad = await pgStore1.createAdCampaign({
        platform: "meta",
        appId: "ntwrk",
        city: "nyc",
        name: "PG Persist Ad",
        dailyBudgetCents: 3000,
        destinationUrl: "https://ntwrk.party",
        status: "active",
        externalRef: "meta_cmp_pg_1",
      });
      const dev = await pgStore1.upsertDevice({
        label: "pg-device-takeover-1",
        platform: "android",
        hostMachine: "host-pg",
        serialOrUdid: "PG-SER-001",
        status: "needs_takeover",
        batteryPct: 65,
        tempC: 30,
      });
      await pgStore1.resolveDeviceTakeover(dev.id, { resolution: "completed", note: "PG resolved" });

      // Simulate restart with fresh PgMarketingStore instance
      const pgStore2 = new PgMarketingStore(sql, { clock, hashKey: "wave4a-pg-key" });
      const rollup = await pgStore2.getAnalyticsRollup("w4a:test:rollup");
      expect(rollup).toMatchObject({ rollupKind: "funnel", metrics: { visits: 42, signups: 7 } });

      const trace = await pgStore2.getTrajectoryManifest("trace-w4a-persist-1");
      expect(trace).toMatchObject({ traceId: "trace-w4a-persist-1", spanCount: 3, flags: ["clean"] });

      const adLoaded = await pgStore2.getAdCampaign(ad.id);
      expect(adLoaded).toMatchObject({ id: ad.id, name: "PG Persist Ad", externalRef: "meta_cmp_pg_1" });

      const devLoaded = await pgStore2.getDevice(dev.id);
      expect(devLoaded).toMatchObject({ id: dev.id, status: "online", leaseHolder: null });
    } finally {
      await sql.close();
      const cleanup = new SQL({ url: adminUrl, max: 1 });
      try {
        await cleanup.unsafe(`drop database if exists ${dbName} with (force)`);
      } finally {
        await cleanup.close();
      }
    }
  }, 60_000);
});
