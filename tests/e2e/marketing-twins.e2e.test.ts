// spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"
// spec/marketingPolicy.md, "Story: Enforce anti-fraud payout caps, BD deal bounds, and bandit eligibility"
// spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence"
// spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"
// spec/marketingPolicy.md, "Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake"
// spec/marketingPolicy.md, "Story: Enforce brand isolation, video QA gates, BD kit verification, bandit reallocation bounds, and k-anonymous demand reporting"
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createMarketingServer } from "../../apps/marketing/src/server.ts";
import { PgMarketingStore } from "../../apps/marketing/src/store.ts";
import {
  SIGNATURE_HEADER as BLOOIO_SIGNATURE_HEADER,
  signBlooioPayload,
} from "../../packages/blooio/src/blooio/webhook.ts";
import { SimClock } from "../../packages/core/src/clock.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { startMockServices, type MockServicesServer } from "../../packages/mock-services/src/index.ts";
import { createTwinFetch, TwinExternalLeakError } from "../../packages/mock-services/src/twin-fetch.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/marketing-twins.e2e.test.ts needs Postgres (REQUIRE_PG=1)");
}

const TEST_TIMEOUT = 120_000;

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

describe.skipIf(!pgAvailable)(
  "Marketing Full-Stack E2E over real Postgres (:54339) + Marketing HTTP server + Digital Twins (zero-egress)",
  () => {
    let dbUrl = "";
    let sql: SQL;
    let store: PgMarketingStore;
    let mockServer: MockServicesServer;
    let server: Awaited<ReturnType<typeof createMarketingServer>>;
    let clock: SimClock;
    let origFetch: typeof fetch;
    let campaignId = "";
    let authHeaders: Record<string, string>;

    const webhookSecret = "e2e-mkt-twins-webhook-secret-32bytes";
    const stripeSecret = "whsec_e2e_mkt_twins_stripe_32bytes";
    const twilioToken = "e2e-mkt-twins-twilio-token-32bytes";
    const blooioSecret = "e2e-mkt-twins-blooio-secret-32bytes";
    const sendgridSecret = "e2e-mkt-twins-sendgrid-secret-32bytes";
    const hashKey = "e2e-mkt-twins-platform-hash-key-32b";

    const forwardedStops: Array<{ phone?: string; platformPhoneHash?: string; reason: string }> = [];

    function makeBridge() {
      return {
        checkContactFence: () =>
          Promise.resolve({
            allowed: true,
            banned: false,
            globallyStopped: false,
            knownMinor: false,
            recycledHold: false,
            source: "platform_pg" as const,
          }),
        forwardPlatformStop: (input: { phone?: string; platformPhoneHash?: string; reason: string }) => {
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
                appId: "ntwrk" as const,
                matchingEnabled: true,
                activeAdultBucket: 18,
                openReviewCount: 3,
                overdueReviewCount: 0,
                outboundWaitingCount: 2,
                lineRestricted: false,
                queuePressurePaused: false,
                closedVenueCount: 0,
              },
              {
                city: "austin",
                appId: "friendship" as const,
                matchingEnabled: true,
                activeAdultBucket: 4,
                openReviewCount: 1,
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
        ping: () => Promise.resolve({ ok: true, mode: "platform_pg" as const, bridgeFunctionsPresent: true }),
      };
    }

    function makeEnv(): Record<string, string> {
      return {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
        MARKETING_WEBHOOK_SECRET: webhookSecret,
        RESEND_WEBHOOK_SECRET: sendgridSecret,
        SENDGRID_WEBHOOK_SECRET: sendgridSecret,
        STRIPE_WEBHOOK_SECRET: stripeSecret,
        TWILIO_AUTH_TOKEN: twilioToken,
        BLOOIO_WEBHOOK_SECRET: blooioSecret,
        TREMENDOUS_WEBHOOK_SECRET: webhookSecret,
        RENTAHUMAN_WEBHOOK_SECRET: webhookSecret,
        DUB_WEBHOOK_SECRET: webhookSecret,
        LUMA_WEBHOOK_SECRET: webhookSecret,
        PLATFORM_HASH_KEY: hashKey,
        MARKETING_UNSUBSCRIBE_SECRET: "e2e-mkt-twins-unsub-secret-32bytes",
      };
    }

    beforeAll(async () => {
      clock = new SimClock(Date.parse("2026-12-03T19:00:00Z"));
      mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 5150 });

      // Install strict zero-egress twin fetch guard on globalThis.fetch.
      origFetch = globalThis.fetch;
      globalThis.fetch = createTwinFetch({
        mockBaseUrl: mockServer.url,
        strict: true,
        baseFetch: origFetch,
        env: { NODE_ENV: "test", MARKETING_ENV: "dev" },
      });

      dbUrl = await migratedDb("mkt_twins");
      sql = new SQL({ url: dbUrl, max: 6 });
      store = new PgMarketingStore(sql, { clock, hashKey });

      const seededCampaign = await store.createCampaign({
        slug: "e2e-mkt-twins-nyc",
        name: "E2E Twins NYC Launch",
        appId: "ntwrk",
        city: "nyc",
        monthlyBudgetCents: 600_000,
        dailyCapCents: 120_000,
        maxTaskCents: 60_000,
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
        token: "e2e-mkt-twins-bearer-token",
        bridge: makeBridge(),
        env: makeEnv(),
      });
      authHeaders = {
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
      };
    }, TEST_TIMEOUT);

    afterAll(async () => {
      if (origFetch) globalThis.fetch = origFetch;
      await server?.stop();
      await mockServer?.stop(true);
      await store?.close();
      await sql?.close();
      if (dbUrl) await dropDb(dbUrl);
    }, TEST_TIMEOUT);

    test("1. Strict zero-egress TwinFetch blocks unmapped external internet hosts", async () => {
      await expect(fetch("https://unmapped-external-egress.invalid/probe")).rejects.toBeInstanceOf(
        TwinExternalLeakError,
      );
    });

    test("2. Paid Ads campaign create/pause/resume + Meta v21.0 & Google :uploadClickConversions", async () => {
      const createdIds: string[] = [];
      for (const platform of ["meta", "google", "reddit", "x"] as const) {
        const createRes = await fetch(`${server.url}/api/ads/campaigns`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            platform,
            appId: "ntwrk",
            city: "nyc",
            name: `E2E Twins ${platform} campaign`,
            dailyBudgetCents: 3500,
            destinationUrl: "https://ntwrk.party/nyc",
            campaignId,
          }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as {
          ok: boolean;
          campaign: { id: string; status: string; externalRef: string | null };
        };
        expect(created.ok).toBe(true);
        expect(created.campaign.externalRef).toBeTruthy();
        createdIds.push(created.campaign.id);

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

      // Meta v21.0 conversion upload
      const metaConv = await fetch(`${server.url}/api/ads/conversions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          platform: "meta",
          eventName: "CompleteRegistration",
          eventId: "meta-conv-e2e-1",
          valueCents: 2000,
          fbclid: "fb.1.e2e.12345",
        }),
      });
      expect(metaConv.status).toBe(200);
      expect(await metaConv.json()).toMatchObject({ ok: true });

      // Google :uploadClickConversions upload
      const googleConv = await fetch(`${server.url}/api/ads/conversions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          platform: "google",
          eventName: "signup_verified",
          eventId: "google-conv-e2e-1",
          valueCents: 2500,
          gclid: "gclid_e2e_67890",
        }),
      });
      expect(googleConv.status).toBe(200);
      expect(await googleConv.json()).toMatchObject({ ok: true });

      expect(createdIds.length).toBe(4);
    });

    test("3. BD callback (Twilio Voice) + 6-digit DTMF PIN verify + 4-digit PIN HTTP 400 rejection", async () => {
      const dealRes = await fetch(`${server.url}/api/bd`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId,
          city: "nyc",
          venueName: "Twins Roastery SoHo",
          vertical: "friendship",
          businessPhone: "+12125550188",
        }),
      });
      expect(dealRes.status).toBe(201);
      const { deal } = (await dealRes.json()) as { deal: { id: string } };

      const issueRes = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ businessPhone: "+12125550188" }),
      });
      expect(issueRes.status).toBe(200);
      const issued = (await issueRes.json()) as {
        expectedPin: string;
        voiceCall?: { ok: boolean; mode: string; provider: string };
      };
      expect(issued.expectedPin).toMatch(/^\d{6}$/);
      expect(issued.voiceCall).toMatchObject({ ok: true, mode: "live", provider: "twilio" });

      // 4-digit PIN must be rejected with HTTP 400
      const reject4 = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pin: "4242" }),
      });
      expect(reject4.status).toBe(400);

      // Valid 6-digit PIN verifies callback
      const verify6 = await fetch(`${server.url}/api/bd/${deal.id}/callback`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pin: issued.expectedPin }),
      });
      expect(verify6.status).toBe(200);
      expect(await verify6.json()).toMatchObject({
        verified: true,
        deal: { id: deal.id, phoneCallbackVerified: true },
      });
    });

    test("4. QR batch -> Dub, Video stage -> media_video + socialAdapters, Print fliers, RentAHuman bounty & Luma event", async () => {
      const qrRes = await fetch(`${server.url}/api/qr-batches`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId,
          city: "nyc",
          batchCode: "NYC-E2E-TWINS-QR01",
          destinationUrl: "https://ntwrk.party/?ref=e2e-twins",
        }),
      });
      expect(qrRes.status).toBe(201);
      const qrData = (await qrRes.json()) as {
        batch: { dubLinkId: string | null };
        dubReceipt?: { ok: boolean; mode: string };
      };
      expect(qrData.dubReceipt).toMatchObject({ ok: true, mode: "live" });
      expect(qrData.batch.dubLinkId).toBeTruthy();

      const vidCreate = await fetch(`${server.url}/api/videos`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId,
          title: "SoHo 6-Seat Table Cut",
          platform: "tiktok",
          hook: "Skip awkward mixers — try a 6-seat NYC coffee table #Ad",
          script: "Meet 5 real neighbors in SoHo over morning coffee via ntwrk.party #Ad",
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
        asset: { stage: "voice_render" },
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

      const printRes = await fetch(`${server.url}/api/print/fliers`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId,
          provider: "printful",
          quantity: 150,
          productSpec: "5x7 Matte Card",
          artworkUrl: "https://ntwrk.party/assets/flier.png",
          shipToName: "Field Ops",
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
          title: "West Village Tabletop Cards",
          description: "Deliver 30 QR table cards to partner coffee shops.",
          city: "nyc",
          locationHint: "West Village",
          budgetCents: 6000,
        }),
      });
      expect(bountyRes.status).toBe(201);
      expect(await bountyRes.json()).toMatchObject({ ok: true, receipt: { mode: "live" } });

      const lumaRes = await fetch(`${server.url}/api/events/luma`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId,
          title: "Brooklyn Builders Coffee",
          description: "Curated 6-seat local coffee table.",
          startIso: "2026-12-12T15:00:00Z",
          city: "nyc",
          venueName: "Devocion Williamsburg",
          capacity: 12,
        }),
      });
      expect(lumaRes.status).toBe(201);
      expect(await lumaRes.json()).toMatchObject({ ok: true, receipt: { mode: "live" } });
    });

    test("5. All 5 new inbound webhooks + nested Luma/Dub data.* + SendGrid signature verification", async () => {
      // SendGrid timestamped HMAC
      const sgBody = JSON.stringify([{ event: "delivered", email: "guest@example.com", sg_message_id: "sg-e2e-1" }]);
      const sgTs = String(Math.floor(clock.now() / 1000));
      const sgSig = createHmac("sha256", sendgridSecret).update(`${sgTs}${sgBody}`, "utf8").digest("base64");
      expect(
        (
          await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-twilio-email-event-webhook-timestamp": sgTs,
              "x-twilio-email-event-webhook-signature": sgSig,
            },
            body: sgBody,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-twilio-email-event-webhook-timestamp": sgTs,
              "x-twilio-email-event-webhook-signature": "forged-sig",
            },
            body: sgBody,
          })
        ).status,
      ).toBe(401);

      // Nested Dub data.link.key
      const dubRaw = JSON.stringify({
        event: "link.clicked",
        data: { link: { key: "NYC-E2E-TWINS-QR01" }, click: { id: "clk_e2e_1", city: "nyc" } },
      });
      const dubRes = await fetch(`${server.url}/api/webhooks/dub`, {
        method: "POST",
        headers: { "content-type": "application/json", "dub-signature": signHmacHex(webhookSecret, dubRaw) },
        body: dubRaw,
      });
      expect(dubRes.status).toBe(200);
      expect(await dubRes.json()).toMatchObject({ ok: true, batchCode: "NYC-E2E-TWINS-QR01" });

      // Nested Luma data.event_api_id & data.api_id
      const lumaRaw = JSON.stringify({
        type: "guest.registered",
        data: { api_id: "gst_e2e_1", event_api_id: "evt_e2e_1", city: "nyc", appId: "friendship" },
      });
      const lumaRes = await fetch(`${server.url}/api/webhooks/luma`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-luma-signature": signHmacHex(webhookSecret, lumaRaw) },
        body: lumaRaw,
      });
      expect(lumaRes.status).toBe(200);
      expect(await lumaRes.json()).toMatchObject({ ok: true, eventId: "evt_e2e_1", guestId: "gst_e2e_1" });

      // 1. Twilio form-urlencoded STOP webhook
      const twilioUrl = `${server.url}/api/webhooks/twilio`;
      const twilioParams = { From: "+12125550171", Body: "STOP", MessageSid: "SM_E2E_1" };
      const twilioOk = await fetch(twilioUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": signTwilioForm(twilioToken, twilioUrl, twilioParams),
        },
        body: new URLSearchParams(twilioParams).toString(),
      });
      expect(twilioOk.status).toBe(200);
      expect(await twilioOk.json()).toMatchObject({ ok: true, isStop: true, platformSuppression: "recorded" });
      expect(
        (
          await fetch(twilioUrl, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "invalid" },
            body: new URLSearchParams(twilioParams).toString(),
          })
        ).status,
      ).toBe(401);

      // 2. Blooio signed STOP webhook
      const blooioRaw = JSON.stringify({
        event: "message.received",
        data: { id: "bl_e2e_1", from: "+12125550172", text: "STOP now" },
      });
      const blooioOk = await fetch(`${server.url}/api/webhooks/blooio`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [BLOOIO_SIGNATURE_HEADER]: signBlooioPayload(blooioSecret, blooioRaw, Math.floor(clock.now() / 1000)),
        },
        body: blooioRaw,
      });
      expect(blooioOk.status).toBe(200);
      expect(await blooioOk.json()).toMatchObject({ ok: true, isStop: true, platformSuppression: "recorded" });
      expect(
        (
          await fetch(`${server.url}/api/webhooks/blooio`, {
            method: "POST",
            headers: { "content-type": "application/json", [BLOOIO_SIGNATURE_HEADER]: "t=1,v1=bad" },
            body: blooioRaw,
          })
        ).status,
      ).toBe(401);

      // 3. Stripe signed webhook
      const stripeRaw = JSON.stringify({
        type: "transfer.created",
        data: { object: { id: "tr_e2e_1", status: "paid", amount: 7500 } },
      });
      const stripeTs = Math.floor(clock.now() / 1000);
      const stripeSig = `t=${stripeTs},v1=${createHmac("sha256", stripeSecret).update(`${stripeTs}.${stripeRaw}`, "utf8").digest("hex")}`;
      const stripeOk = await fetch(`${server.url}/api/webhooks/stripe`, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": stripeSig },
        body: stripeRaw,
      });
      expect(stripeOk.status).toBe(200);
      expect(await stripeOk.json()).toMatchObject({ ok: true, provider: "stripe", objectId: "tr_e2e_1" });
      expect(
        (
          await fetch(`${server.url}/api/webhooks/stripe`, {
            method: "POST",
            headers: { "content-type": "application/json", "stripe-signature": `t=${stripeTs},v1=deadbeef` },
            body: stripeRaw,
          })
        ).status,
      ).toBe(401);

      // 4. Tremendous signed webhook
      const tremRaw = JSON.stringify({
        event: "REWARDS.DELIVERED",
        payload: { resource: { id: "rwd_e2e_1" } },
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
      expect(await tremOk.json()).toMatchObject({ ok: true, provider: "tremendous", rewardId: "rwd_e2e_1" });
      expect(
        (
          await fetch(`${server.url}/api/webhooks/tremendous`, {
            method: "POST",
            headers: { "content-type": "application/json", "tremendous-webhook-signature": "deadbeef" },
            body: tremRaw,
          })
        ).status,
      ).toBe(401);

      // 5. RentAHuman signed webhook
      const rahRaw = JSON.stringify({
        event: "bounty.proof_submitted",
        data: { bounty_id: "rah_e2e_1", status: "proof_submitted" },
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
      expect(await rahOk.json()).toMatchObject({ ok: true, provider: "rentahuman", bountyId: "rah_e2e_1" });
      expect(
        (
          await fetch(`${server.url}/api/webhooks/rentahuman`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-rentahuman-signature": "deadbeef" },
            body: rahRaw,
          })
        ).status,
      ).toBe(401);
    });

    test("6. Twilio Lookup anti-fraud + real safetyViolations increment + human stop forwarding + resolve-takeover + k>=5 + PG restart persistence", async () => {
      // Check baseline safetyViolations before triggering a violation
      const ovBeforeRes = await fetch(`${server.url}/api/overview`, { headers: authHeaders });
      expect(ovBeforeRes.status).toBe(200);
      const ovBefore = (await ovBeforeRes.json()) as { safetyViolations: number };
      const baselineViolations = ovBefore.safetyViolations;

      // Twilio Lookup anti-fraud check
      const afRes = await fetch(`${server.url}/api/antifraud`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId,
          personKey: "e2e-person-lookup-1",
          phoneE164: "+12125550166",
          vestingTier: 2,
          amountCents: 1200,
        }),
      });
      expect([201, 403]).toContain(afRes.status);
      const afBody = (await afRes.json()) as { phoneLookup?: { lookupExecuted: boolean } };
      expect(afBody.phoneLookup?.lookupExecuted).toBe(true);

      // Trigger underage safety violation -> real safetyViolations counter must increment
      const minorRes = await fetch(`${server.url}/api/humans`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          handleOrEmailHmac: "e2e-underage-safety-check",
          displayLabel: "Underage Check",
          channel: "email",
          role: "creator",
          city: "nyc",
          lowestAge: 16,
        }),
      });
      expect(minorRes.status).toBe(403);

      const ovAfterRes = await fetch(`${server.url}/api/overview`, { headers: authHeaders });
      expect(ovAfterRes.status).toBe(200);
      const ovAfter = (await ovAfterRes.json()) as { safetyViolations: number };
      expect(ovAfter.safetyViolations).toBeGreaterThan(baselineViolations);

      // POST /api/humans/:id/stop forwarding to platform bridge
      const adultRes = await fetch(`${server.url}/api/humans`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          handleOrEmailHmac: "e2e-adult-stop-forward",
          displayLabel: "Stop Forward Adult",
          channel: "email",
          role: "street_worker",
          city: "nyc",
          lowestAge: 28,
          contactEmail: "stop-forward-e2e@example.com",
        }),
      });
      expect(adultRes.status).toBe(201);
      const { human } = (await adultRes.json()) as { human: { id: string } };

      const stopsBefore = forwardedStops.length;
      const stopRes = await fetch(`${server.url}/api/humans/${human.id}/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ phone: "+12125550199", reason: "operator_e2e_stop" }),
      });
      expect(stopRes.status).toBe(200);
      expect(await stopRes.json()).toMatchObject({
        human: { id: human.id },
        platformSuppression: "recorded",
      });
      expect(forwardedStops.length).toBeGreaterThan(stopsBefore);
      expect(forwardedStops.at(-1)).toMatchObject({
        reason: "operator_e2e_stop",
      });
      expect(
        forwardedStops.at(-1)?.platformPhoneHash ?? forwardedStops.at(-1)?.phone,
      ).toBeTruthy();

      // POST /api/devices/:id/resolve-takeover
      const devRes = await fetch(`${server.url}/api/devices`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          label: "pixel-e2e-twins-1",
          platform: "android",
          hostMachine: "mac-e2e-1",
          serialOrUdid: "SER-TWINS-001",
          status: "needs_takeover",
          batteryPct: 74,
          tempC: 29,
        }),
      });
      expect(devRes.status).toBe(201);
      const { device } = (await devRes.json()) as { device: { id: string } };

      const resolveRes = await fetch(`${server.url}/api/devices/${device.id}/resolve-takeover`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ resolution: "completed", note: "Resolved in E2E twins test" }),
      });
      expect(resolveRes.status).toBe(200);
      expect(await resolveRes.json()).toMatchObject({
        ok: true,
        device: { id: device.id, status: "online", leaseHolder: null },
      });

      // GET /api/analytics/supply-demand k >= 5 suppression
      const sdRes = await fetch(`${server.url}/api/analytics/supply-demand`, { headers: authHeaders });
      expect(sdRes.status).toBe(200);
      const sd = (await sdRes.json()) as {
        kMin: number;
        supplyDemandCells: Array<{
          city: string;
          lane: string;
          supply: number | null;
          demand: number | null;
          suppressed: boolean;
        }>;
      };
      expect(sd.kMin).toBe(5);
      expect(sd.supplyDemandCells.find((c) => c.city === "nyc" && c.lane === "ntwrk")).toEqual({
        city: "nyc",
        lane: "ntwrk",
        supply: 18,
        demand: 23,
        suppressed: false,
      });
      expect(sd.supplyDemandCells.find((c) => c.city === "austin" && c.lane === "friendship")).toEqual({
        city: "austin",
        lane: "friendship",
        supply: null,
        demand: null,
        suppressed: true,
      });

      // Persist analytics_rollups & trajectory_manifests, then restart store + server to verify PG durability
      await store.upsertAnalyticsRollup({
        rollupKey: "e2e:twins:nyc:funnel",
        rollupKind: "funnel",
        city: "nyc",
        appId: "ntwrk",
        metrics: { visits: 120, signups: 19 },
      });
      await store.upsertTrajectoryManifest({
        traceId: "trace-e2e-twins-restart-1",
        appId: "marketing",
        kind: "agent_turn",
        entityId: "operator",
        status: "ok",
        startedAt: clock.now(),
        endedAt: clock.now() + 180,
        spanCount: 4,
        flags: ["zero_egress"],
        manifest: { traceId: "trace-e2e-twins-restart-1", durationMs: 180 },
      });

      // Simulate full server + store restart on the same Postgres database
      await server.stop();
      const restartedStore = new PgMarketingStore(sql, { clock, hashKey });
      server = await createMarketingServer({
        store: restartedStore,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: "e2e-mkt-twins-bearer-token",
        bridge: makeBridge(),
        env: makeEnv(),
      });
      store = restartedStore;

      const rollupAfter = await restartedStore.getAnalyticsRollup("e2e:twins:nyc:funnel");
      expect(rollupAfter).toMatchObject({
        rollupKey: "e2e:twins:nyc:funnel",
        rollupKind: "funnel",
        metrics: { visits: 120, signups: 19 },
      });
      const manifestAfter = await restartedStore.getTrajectoryManifest("trace-e2e-twins-restart-1");
      expect(manifestAfter).toMatchObject({
        traceId: "trace-e2e-twins-restart-1",
        spanCount: 4,
        flags: ["zero_egress"],
      });

      const adsAfterRestart = await fetch(`${server.url}/api/ads/campaigns`, { headers: authHeaders });
      expect(adsAfterRestart.status).toBe(200);
      const adsJson = (await adsAfterRestart.json()) as { campaigns: Array<{ name: string }> };
      expect(adsJson.campaigns.length).toBeGreaterThanOrEqual(4);

      const devAfterRestart = await restartedStore.getDevice(device.id);
      expect(devAfterRestart).toMatchObject({ id: device.id, status: "online", leaseHolder: null });
    });
  },
);
