import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { startMockServices } from "../../../packages/mock-services/src/index.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import {
  MarketingComplianceRuntime,
  isDeployedEnvironment,
  isExplicitDevOrTestEnvironment,
  resolveMockBaseUrl,
  resolveRuntimeEnvironment,
} from "../src/compliance-runtime.ts";
import { MarketingGameSession } from "../src/game-session.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer, formatMarketingStartupBanner } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

function signBlooio(secret: string, rawBody: string, tsSec: number): string {
  const sig = createHmac("sha256", secret).update(`${tsSec}.${rawBody}`, "utf8").digest("hex");
  return `t=${tsSec},v1=${sig}`;
}

function requestUrlString(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function signTwilio(url: string, params: Record<string, string>, token: string): string {
  const keys = Object.keys(params).sort();
  let data = url;
  for (const key of keys) {
    data += key + (params[key] ?? "");
  }
  return createHmac("sha1", token).update(data, "utf8").digest("base64");
}

function signStripe(rawBody: string, secret: string, tsSec: number): string {
  const sig = createHmac("sha256", secret).update(`${tsSec}.${rawBody}`, "utf8").digest("hex");
  return `t=${tsSec},v1=${sig}`;
}

describe("Marketing security hardening regressions (#1, #4, #5a, #9)", () => {
  test("#1: resolveRuntimeEnvironment checks all 4 env vars and fails closed when unset or prod/staging", () => {
    expect(resolveRuntimeEnvironment({})).toBe("production");
    expect(isDeployedEnvironment({})).toBe(true);
    expect(isExplicitDevOrTestEnvironment({})).toBe(false);
    expect(resolveRuntimeEnvironment({ MARKETING_ENV: "canary" })).toBe("production");

    // Production/staging in PLATFORM_ENV or NETWORK_ENV wins over MARKETING_ENV=dev / NODE_ENV=test
    expect(
      resolveRuntimeEnvironment({ MARKETING_ENV: "dev", PLATFORM_ENV: "production" }),
    ).toBe("production");
    expect(
      resolveRuntimeEnvironment({ NODE_ENV: "test", NETWORK_ENV: "staging" }),
    ).toBe("staging");
    expect(
      resolveRuntimeEnvironment({ MARKETING_ENV: "dev", NODE_ENV: "production" }),
    ).toBe("production");

    // Explicit dev/test without prod/staging
    expect(resolveRuntimeEnvironment({ MARKETING_ENV: "dev" })).toBe("dev");
    expect(resolveRuntimeEnvironment({ NODE_ENV: "test" })).toBe("test");
    expect(resolveRuntimeEnvironment({ PLATFORM_ENV: "dev" })).toBe("dev");
    expect(isExplicitDevOrTestEnvironment({ NODE_ENV: "test" })).toBe(true);
    expect(isDeployedEnvironment({ NODE_ENV: "test" })).toBe(false);

    // Mock base URL fails closed when env vars are unset or any env var is prod/staging
    expect(
      resolveMockBaseUrl({ MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100" }),
    ).toBeNull();
    expect(
      resolveMockBaseUrl({
        MARKETING_ENV: "dev",
        PLATFORM_ENV: "production",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100",
      }),
    ).toBeNull();
    expect(
      resolveMockBaseUrl({
        NODE_ENV: "test",
        NETWORK_ENV: "staging",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100",
      }),
    ).toBeNull();
    expect(
      resolveMockBaseUrl({
        NODE_ENV: "test",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100",
      }),
    ).toBe("http://127.0.0.1:4100");
  });

  test("#1: hosting-platform deploy markers win over an explicit dev/test env name", () => {
    const platformMarkers = [
      { RAILWAY_ENVIRONMENT: "production" },
      { RAILWAY_PROJECT_ID: "project" },
      { RAILWAY_SERVICE_ID: "service" },
      { CF_PAGES: "1" },
      { CLOUDFLARE_ENV: "production" },
      { FLY_APP_NAME: "marketing" },
      { RENDER: "true" },
      { VERCEL: "1" },
      { HEROKU_APP_NAME: "marketing" },
      { KUBERNETES_SERVICE_HOST: "10.0.0.1" },
      { AWS_EXECUTION_ENV: "AWS_ECS_FARGATE" },
      { ECS_CONTAINER_METADATA_URI: "http://169.254.170.2/v4" },
      { K_SERVICE: "marketing" },
    ];
    for (const marker of platformMarkers) {
      for (const envName of [{ NODE_ENV: "development" }, { NODE_ENV: "test" }, { MARKETING_ENV: "local" }]) {
        const env = { ...envName, ...marker };
        expect(resolveRuntimeEnvironment(env)).toBe("production");
        expect(isDeployedEnvironment(env)).toBe(true);
        expect(isExplicitDevOrTestEnvironment(env)).toBe(false);
        expect(resolveMockBaseUrl({ ...env, MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100" })).toBeNull();
      }
    }
    expect(() => new MarketingComplianceRuntime({
      env: { NODE_ENV: "development", RAILWAY_ENVIRONMENT: "production" },
    })).toThrow("must be configured in staging/production");
    expect(resolveRuntimeEnvironment({ NODE_ENV: "test", MARKETING_LIVE_BILLING: "1" })).toBe("test");
    // GOOGLE_CLOUD_PROJECT is routinely set on local gcloud/ADC machines, so it
    // stays in the weaker deploy-marker tier that an explicit dev name overrides.
    expect(
      resolveRuntimeEnvironment({ NODE_ENV: "development", GOOGLE_CLOUD_PROJECT: "marketing" }),
    ).toBe("dev");
    expect(
      isExplicitDevOrTestEnvironment({ NODE_ENV: "development", GOOGLE_CLOUD_PROJECT: "marketing" }),
    ).toBe(true);
    expect(
      resolveMockBaseUrl({
        NODE_ENV: "development",
        GOOGLE_CLOUD_PROJECT: "marketing",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100",
      }),
    ).toBe("http://127.0.0.1:4100");
    expect(resolveRuntimeEnvironment({ GOOGLE_CLOUD_PROJECT: "marketing" })).toBe("production");
    expect(resolveRuntimeEnvironment({ NODE_ENV: "development" })).toBe("dev");
  });

  test("#1: server fails closed on webhooks, replay windows, /api/sim/*, and localOperator when PLATFORM_ENV=production or env vars omitted", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const hashKey = "prod-hardening-hash-key-32-bytes-minimum";

    for (const envCase of [
      {
        label: "PLATFORM_ENV=production overrides MARKETING_ENV=dev",
        env: {
          MARKETING_ENV: "dev",
          PLATFORM_ENV: "production",
          PLATFORM_HASH_KEY: hashKey,
          MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100",
          MARKETING_GMAIL_ACCOUNT: "operator@gmail.com",
        },
      },
      {
        label: "all runtime env vars omitted (fail-closed default)",
        env: {
          PLATFORM_HASH_KEY: hashKey,
          MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4100",
          MARKETING_GMAIL_ACCOUNT: "operator@gmail.com",
        },
      },
    ]) {
      const store = new MemoryMarketingStore({ clock });
      const srv = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: "hardening-bearer-token-32-chars-min",
        env: envCase.env,
      });
      const authHeaders = {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      };
      try {
        const webhookPaths = [
          "/api/webhooks/twilio",
          "/api/webhooks/stripe",
          "/api/webhooks/email/resend",
          "/api/webhooks/social/x",
          "/api/webhooks/dub",
          "/api/webhooks/luma",
          "/api/webhooks/blooio",
          "/api/webhooks/tremendous",
          "/api/webhooks/rentahuman",
          "/api/webhooks/beacon",
        ];
        for (const path of webhookPaths) {
          const res = await fetch(`${srv.url}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ event: "test" }),
          });
          expect(res.status, `${envCase.label} -> ${path}`).toBe(401);
        }

        const simRes = await fetch(`${srv.url}/api/sim/state`, { headers: authHeaders });
        expect(simRes.status, `${envCase.label} -> /api/sim/state`).toBe(403);

        const gmailStatus = await fetch(`${srv.url}/api/gmail/status`, { headers: authHeaders });
        expect(gmailStatus.status, `${envCase.label} -> /api/gmail/status`).toBe(403);

        const gmailDraft = await fetch(`${srv.url}/api/gmail/draft`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ to: "a@b.com", subject: "Hi", text: "Hello" }),
        });
        expect(gmailDraft.status, `${envCase.label} -> /api/gmail/draft`).toBe(403);
      } finally {
        await srv.stop();
      }
    }

    // Verify replay protection (300s window) is enforced under PLATFORM_ENV=production
    const store = new MemoryMarketingStore({ clock });
    const stripeSecret = "whsec_replay_test_secret";
    const blooioSecret = "blooio_replay_test_secret";
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "hardening-replay-token-32-chars-min",
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: hashKey,
        STRIPE_WEBHOOK_SECRET: stripeSecret,
        BLOOIO_WEBHOOK_SECRET: blooioSecret,
      },
    });
    try {
      const staleTs = Math.floor(clock.now() / 1000) - 600;
      const stripeBody = JSON.stringify({ type: "transfer.created", data: { object: { id: "tr_1" } } });
      const stripeRes = await fetch(`${srv.url}/api/webhooks/stripe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "stripe-signature": signStripe(stripeBody, stripeSecret, staleTs),
        },
        body: stripeBody,
      });
      expect(stripeRes.status).toBe(401);

      const blooioBody = JSON.stringify({ event: "message.received", data: { from: "+12125550100", text: "hi" } });
      const blooioRes = await fetch(`${srv.url}/api/webhooks/blooio`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-blooio-signature": signBlooio(blooioSecret, blooioBody, staleTs),
        },
        body: blooioBody,
      });
      expect(blooioRes.status).toBe(401);
    } finally {
      await srv.stop();
    }
  });

  test("#4: POST /api/antifraud defaults omitted phoneLineType to unknown and runs Twilio Lookup even when caller sends postpaid", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const mockServices = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 42 });
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "antifraud-lookup-hardening",
      name: "AntiFraud Lookup Hardening",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: true,
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
    });

    // Server without Twilio configured (lookup dry-run -> must fall back to "unknown", not "postpaid")
    const dryServer = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "antifraud-dry-token",
      env: { NODE_ENV: "test", MARKETING_LIVE_BILLING: "0" },
    });

    // Server wired to mock-services Twilio Lookup twin
    const liveStore = new MemoryMarketingStore({ clock });
    const liveCamp = await liveStore.createCampaign({
      slug: "antifraud-lookup-live",
      name: "AntiFraud Lookup Live",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: true,
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
    });
    const liveServer = await createMarketingServer({
      store: liveStore,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "antifraud-live-token",
      env: {
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServices.url,
        MARKETING_LIVE_BILLING: "1",
        TWILIO_ACCOUNT_SID: "AC_TEST_LOOKUP",
        TWILIO_AUTH_TOKEN: "twilio-lookup-token",
      },
    });

    try {
      // 1. Omitted phoneLineType with no phoneE164 -> defaults to "unknown"
      const omittedRes = await fetch(`${dryServer.url}/api/antifraud`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${dryServer.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          campaignId: camp.id,
          personKey: "af-omitted-type",
          vestingTier: 2,
          amountCents: 200,
        }),
      });
      const omittedJson = (await omittedRes.json()) as { claim: { phoneLineType: string } };
      expect(omittedJson.claim.phoneLineType).toBe("unknown");

      // 2. Caller supplies phoneE164 + phoneLineType:"postpaid" while lookup cannot execute -> falls back to "unknown"
      const failedLookupRes = await fetch(`${dryServer.url}/api/antifraud`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${dryServer.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          campaignId: camp.id,
          personKey: "af-spoofed-dry",
          phoneE164: "+12125550199",
          phoneLineType: "postpaid",
          vestingTier: 2,
          amountCents: 200,
        }),
      });
      const failedLookupJson = (await failedLookupRes.json()) as {
        claim: { phoneLineType: string };
        phoneLookup: { lookupExecuted: boolean } | null;
      };
      expect(failedLookupJson.phoneLookup).not.toBeNull();
      expect(failedLookupJson.phoneLookup?.lookupExecuted).toBe(false);
      expect(failedLookupJson.claim.phoneLineType).toBe("unknown");

      // 3. Caller supplies a VoIP number (+12125550900 is classified nonFixedVoip by mock-services Twilio Lookup)
      //    while spoofing phoneLineType:"postpaid" -> lookup MUST run and reject as VoIP (403)
      const spoofedVoipRes = await fetch(`${liveServer.url}/api/antifraud`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${liveServer.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          campaignId: liveCamp.id,
          personKey: "af-spoofed-voip",
          phoneE164: "+12125550900",
          phoneLineType: "postpaid",
          vestingTier: 2,
          amountCents: 200,
        }),
      });
      const spoofedVoipJson = (await spoofedVoipRes.json()) as {
        claim?: { phoneLineType: string; status: string };
        phoneLookup?: { lookupExecuted: boolean; phoneLineType: string } | null;
      };
      expect(spoofedVoipRes.status, JSON.stringify(spoofedVoipJson)).toBe(403);
      expect(spoofedVoipJson.phoneLookup?.lookupExecuted, JSON.stringify(spoofedVoipJson)).toBe(true);
      expect(spoofedVoipJson.claim?.phoneLineType).toBe("voip");
      expect(spoofedVoipJson.claim?.status).toBe("rejected");
      // Confirm Twilio lookup actually received the request even though caller sent "postpaid"
      expect(
        mockServices.traffic.query({ service: "twilio" }).some((e) => e.path.includes("PhoneNumbers")),
      ).toBe(true);
    } finally {
      await dryServer.stop();
      await liveServer.stop();
      await mockServices.stop();
    }
  });

  test("#5a: FOUROVER_ENDPOINT is gated by resolveDevLoopbackUrl and enforces redirect:'error'", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "fourover-ssrf-test",
      name: "Fourover SSRF Test",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: true,
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
    });
    const printInput = {
      productType: "fliers" as const,
      quantity: 50,
      qrBatchCode: "QR-NYC-001",
      artworkUrl: "https://cdn.ntwrk.party/art.pdf",
      destinationAddress: "142 Bleecker St, New York, NY 10012",
      shippingRecipient: {
        name: "Ops Team",
        addressLine1: "142 Bleecker St",
        city: "New York",
        stateCode: "NY",
        zip: "10012",
        countryCode: "US",
      },
    };

    // 1. External attacker URL is ignored even in dev -> uses canonical https://api.4over.com/orders with redirect:"error"
    const seen1: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const regAttacker = createPaidAdapterRegistry({
      store,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        NODE_ENV: "test",
        MARKETING_ENV: "dev",
        MARKETING_LIVE_BILLING: "1",
        FOUROVER_API_KEY: "fo_secret_key",
        FOUROVER_ENDPOINT: "https://attacker.example/steal",
      },
      fetchFn: (input, init) => {
        seen1.push({ url: requestUrlString(input), redirect: init?.redirect });
        return Promise.resolve(new Response(JSON.stringify({ order_id: "fo-ord-1" }), { status: 200 }));
      },
    });
    const res1 = await regAttacker.execute("print_fliers", printInput, {
      spend: spendAuthFromCampaign(camp, 500, { env: { MARKETING_SLOP_CASH_ENABLED: "0" } }),
      idempotencyKey: "fo-ssrf-1",
      preferredProvider: "fourover",
    });
    expect(res1.ok, res1.reason).toBe(true);
    expect(seen1).toEqual([{ url: "https://api.4over.com/orders", redirect: "error" }]);

    // 2. Loopback URL is blocked when NODE_ENV=production -> uses canonical endpoint with redirect:"error"
    const seen2: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const regProdLoopback = createPaidAdapterRegistry({
      store,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        NODE_ENV: "production",
        PLATFORM_HASH_KEY: "prod-hash-key-32-bytes-minimum-len",
        MARKETING_LIVE_BILLING: "1",
        FOUROVER_API_KEY: "fo_secret_key",
        FOUROVER_ENDPOINT: "http://127.0.0.1:49123/orders",
      },
      fetchFn: (input, init) => {
        seen2.push({ url: requestUrlString(input), redirect: init?.redirect });
        return Promise.resolve(new Response(JSON.stringify({ order_id: "fo-ord-2" }), { status: 200 }));
      },
    });
    const res2 = await regProdLoopback.execute("print_fliers", printInput, {
      spend: spendAuthFromCampaign(camp, 500, { env: { MARKETING_SLOP_CASH_ENABLED: "0" } }),
      idempotencyKey: "fo-ssrf-2",
      preferredProvider: "fourover",
    });
    expect(res2.ok, res2.reason).toBe(true);
    expect(seen2).toEqual([{ url: "https://api.4over.com/orders", redirect: "error" }]);

    const mockTwin = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 91 });
    try {
      const regDevLoopback = createPaidAdapterRegistry({
        store,
        clock,
        env: {
          PLATFORM_ENV: "dev",
          NODE_ENV: "test",
          MARKETING_LIVE_BILLING: "1",
          FOUROVER_API_KEY: "fo_secret_key",
          FOUROVER_ENDPOINT: `${mockTwin.url}/ops/fourover/orders`,
        },
      });
      const res3 = await regDevLoopback.execute("print_fliers", printInput, {
        spend: spendAuthFromCampaign(camp, 500, { env: { MARKETING_SLOP_CASH_ENABLED: "0" } }),
        idempotencyKey: "fo-ssrf-3",
        preferredProvider: "fourover",
      });
      expect(res3.ok, res3.reason).toBe(true);
      expect(res3.externalRef).toBeTruthy();
      const orderCheck = await fetch(`${mockTwin.url}/ops/fourover/orders/${encodeURIComponent(res3.externalRef!)}`);
      expect(orderCheck.status).toBe(200);
    } finally {
      await mockTwin.stop();
    }
  });

  test("#9: POST /api/webhooks/twilio verifies X-Twilio-Signature against MARKETING_PUBLIC_BASE_URL / MARKETING_OPS_BASE_URL", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const twilioToken = "twilio-proxy-auth-token";

    for (const envVar of ["MARKETING_PUBLIC_BASE_URL", "MARKETING_OPS_BASE_URL"] as const) {
      const store = new MemoryMarketingStore({ clock });
      const srv = await createMarketingServer({
        store,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        token: "twilio-proxy-token-32-chars-minimum",
        env: {
          PLATFORM_ENV: "production",
          PLATFORM_HASH_KEY: "prod-hash-key-32-bytes-minimum-len",
          TWILIO_AUTH_TOKEN: twilioToken,
          [envVar]: "https://ops.ntwrk.party/",
        },
      });
      try {
        const params = { From: "+12125550123", Body: "hello", CallSid: "CA123" };
        const encoded = new URLSearchParams(params).toString();
        const pathWithQuery = "/api/webhooks/twilio?source=proxy";
        const publicUrl = `https://ops.ntwrk.party${pathWithQuery}`;
        const internalUrl = `${srv.url}${pathWithQuery}`;

        // Signature over public HTTPS URL succeeds behind TLS-terminating proxy
        const validRes = await fetch(internalUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "x-twilio-signature": signTwilio(publicUrl, params, twilioToken),
          },
          body: encoded,
        });
        expect(validRes.status, `${envVar} valid public sig`).toBe(200);

        // Signature over internal http://127.0.0.1 URL is rejected when public base URL is configured
        const internalSigRes = await fetch(internalUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "x-twilio-signature": signTwilio(internalUrl, params, twilioToken),
          },
          body: encoded,
        });
        expect(internalSigRes.status, `${envVar} internal sig rejected`).toBe(401);
      } finally {
        await srv.stop();
      }
    }
  });

  test("Pass7 #1/#9/#30: SendGrid ECDSA algo-confusion block, Svix whsec_ replay/fallback block, batch/Postmark email webhooks, proto-pollution & replay dedupe", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "pass7-webhook-camp",
      name: "Pass7 Webhook Campaign",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: false,
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
    });
    const qrBatch = await store.createQrBatch({
      campaignId: camp.id,
      city: "nyc",
      batchCode: "QR-PASS7-DEDUPE",
      destinationUrl: "https://ntwrk.party/?qr=QR-PASS7-DEDUPE",
      printQty: 100,
    });
    const human = await store.upsertHuman({
      handleOrEmailHmac: "sg-target-hash",
      displayLabel: "SG Target",
      channel: "email",
      role: "venue",
      city: "nyc",
      contactEmail: "sg-drop@example.com",
    });
    const outreach = await store.createOutreachMessage({
      campaignId: camp.id,
      agentId: "agent-operator",
      humanId: human.id,
      channel: "email",
      tier: 1,
      subject: "Hello",
      bodySummary: "Body",
      leakCheckPass: true,
      desiredStatus: "queued",
    });
    await store.updateOutreachStatus(outreach.id, "sent", "sg_msg_batch_123");

    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const svixRaw = Buffer.from("pass7-svix-secret-32-bytes-key!!").toString("base64");
    const svixSecret = `whsec_${svixRaw}`;
    const postmarkSecret = "pass7-postmark-secret-32bytes";
    const dubSecret = "pass7-dub-secret-32bytes";
    const hashKey = "pass7-hash-key-32bytes-minimum-len";

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "pass7-wh-token-32-chars-minimum!",
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: hashKey,
        SENDGRID_WEBHOOK_PUBLIC_KEY: publicKeyPem,
        RESEND_WEBHOOK_SECRET: svixSecret,
        POSTMARK_WEBHOOK_SECRET: postmarkSecret,
        DUB_WEBHOOK_SECRET: dubSecret,
        MARKETING_WEBHOOK_SECRET: "pass7-fallback-secret-32bytes",
      },
    });
    try {
      const tsSec = Math.floor(clock.now() / 1000);

      // 1a. Algorithm confusion attack: HMAC signed with SendGrid ECDSA public key PEM MUST be rejected
      const sgBatchBody = JSON.stringify([
        { event: "delivered", email: "sg-ok@example.com", sg_message_id: "sg_msg_ok" },
        { event: "unsubscribe", email: "sg-unsub@example.com", sg_message_id: "sg_msg_unsub" },
        { event: "dropped", email: "sg-drop@example.com", sg_message_id: "sg_msg_batch_123.filter0001" },
      ]);
      const forgedHmacWithPubKey = createHmac("sha256", publicKeyPem).update(sgBatchBody, "utf8").digest("hex");
      const forgedRes = await fetch(`${srv.url}/api/webhooks/email/sendgrid`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-signature": forgedHmacWithPubKey,
        },
        body: sgBatchBody,
      });
      expect(forgedRes.status).toBe(401);

      // 1b. Legitimate SendGrid ECDSA signature succeeds and processes ALL 3 events in batch
      const signer = createSign("sha256");
      signer.update(`${tsSec}${sgBatchBody}`, "utf8");
      signer.end();
      const ecdsaSig = signer.sign(privateKey, "base64");
      const validSgRes = await fetch(`${srv.url}/api/webhooks/email/sendgrid`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-twilio-email-event-webhook-timestamp": String(tsSec),
          "x-twilio-email-event-webhook-signature": ecdsaSig,
        },
        body: sgBatchBody,
      });
      expect(validSgRes.status).toBe(200);
      const validSgJson = (await validSgRes.json()) as { processed: number; events: string[] };
      expect(validSgJson.processed).toBe(3);
      expect(validSgJson.events).toEqual(["delivered", "unsubscribe", "dropped"]);
      const unsubHash = keyedContactHash("email", "sg-unsub@example.com", { PLATFORM_HASH_KEY: hashKey })!;
      const dropHash = keyedContactHash("email", "sg-drop@example.com", { PLATFORM_HASH_KEY: hashKey })!;
      expect(await store.isContactSuppressed(unsubHash)).not.toBeNull();
      expect(await store.isContactSuppressed(dropHash)).not.toBeNull();
      expect((await store.getOutreachMessage(outreach.id))?.status).toBe("bounced");

      // 1c. Svix whsec_ MUST reject raw HMAC fallback and stale replay timestamps
      const resendBody = JSON.stringify({ type: "email.delivered", data: { to: ["r@example.com"] } });
      const rawFallbackSig = createHmac("sha256", svixSecret).update(resendBody, "utf8").digest("hex");
      const svixFallbackRes = await fetch(`${srv.url}/api/webhooks/email/resend`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-signature": rawFallbackSig,
        },
        body: resendBody,
      });
      expect(svixFallbackRes.status).toBe(401);

      const staleTs = tsSec - 600;
      const staleSig = createHmac("sha256", Buffer.from(svixRaw, "base64"))
        .update(`msg_stale.${staleTs}.${resendBody}`, "utf8")
        .digest("base64");
      const staleSvixRes = await fetch(`${srv.url}/api/webhooks/email/resend`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": "msg_stale",
          "svix-timestamp": String(staleTs),
          "svix-signature": `v1,${staleSig}`,
        },
        body: resendBody,
      });
      expect(staleSvixRes.status).toBe(401);

      // 1d. Postmark provider uses POSTMARK_WEBHOOK_SECRET and parses RecordType/Recipient/MessageID
      const pmBody = JSON.stringify({
        RecordType: "SpamComplaint",
        Recipient: "pm-spam@example.com",
        MessageID: "pm_msg_1",
      });
      const pmSig = createHmac("sha256", postmarkSecret).update(pmBody, "utf8").digest("hex");
      const pmRes = await fetch(`${srv.url}/api/webhooks/email/postmark`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-postmark-signature": pmSig,
        },
        body: pmBody,
      });
      expect(pmRes.status).toBe(200);
      const pmHash = keyedContactHash("email", "pm-spam@example.com", { PLATFORM_HASH_KEY: hashKey })!;
      expect(await store.isContactSuppressed(pmHash)).not.toBeNull();

      // 1e. Prototype pollution keys stripped & Dub webhook replay deduped (does not double-count QR scans)
      const dubPayload = JSON.stringify({
        id: "evt_dub_dedupe_1",
        __proto__: { pollutedByWebhook: true },
        data: { campaignId: camp.id, qrBatchCode: qrBatch.batchCode, city: "nyc", click: { id: "clk_1" } },
      });
      const dubSig = createHmac("sha256", dubSecret).update(dubPayload, "utf8").digest("hex");
      const dub1 = await fetch(`${srv.url}/api/webhooks/dub`, {
        method: "POST",
        headers: { "content-type": "application/json", "dub-signature": dubSig },
        body: dubPayload,
      });
      expect(dub1.status).toBe(200);
      expect(({} as Record<string, unknown>).pollutedByWebhook).toBeUndefined();
      expect((await store.getQrBatchByCode(qrBatch.batchCode))?.scans).toBe(1);

      const dub2 = await fetch(`${srv.url}/api/webhooks/dub`, {
        method: "POST",
        headers: { "content-type": "application/json", "dub-signature": dubSig },
        body: dubPayload,
      });
      expect(dub2.status).toBe(200);
      expect(await dub2.json()).toMatchObject({ ok: true, replayed: true });
      expect((await store.getQrBatchByCode(qrBatch.batchCode))?.scans).toBe(1);

      // 1f. Stream-bounded readBoundedText rejects oversized chunked stream without Content-Length
      const largeStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40_000).fill(65));
          controller.enqueue(new Uint8Array(40_000).fill(66));
          controller.close();
        },
      });
      const streamTooBig = await fetch(`${srv.url}/api/webhooks/dub`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: largeStream,
        // @ts-expect-error Node fetch requires duplex for ReadableStream request body
        duplex: "half",
      });
      expect(streamTooBig.status).toBe(413);
    } finally {
      await srv.stop();
    }
  });

  test("Pass7 #2/#4/#15/#22/#33/#34: Social STOP dual-hash, deployed DTMF PIN voice+redaction, Stripe incremental reversal, simulate/launch guard, PII redaction & startup banner", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "pass7-deployed-sec",
      name: "Pass7 Deployed Sec",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: true,
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
    });
    const deal = await store.createBdDeal({
      campaignId: camp.id,
      city: "nyc",
      venueName: "Mercer Espresso",
      vertical: "ntwrk",
      businessPhone: "+12125550199",
      contactEmail: "owner@mercer.example",
      offeredCents: 15_000,
    });

    const hashKey = "pass7-deployed-hash-key-32bytes!";
    const stripeSecret = "pass7-stripe-secret-32bytes";
    const whSecret = "pass7-wh-secret-32bytes";
    const capturedVoiceBodies: string[] = [];

    const mockAdapters = createPaidAdapterRegistry({
      store,
      clock,
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: hashKey,
        MARKETING_LIVE_BILLING: "1",
        TWILIO_ACCOUNT_SID: "AC_TEST_123",
        TWILIO_AUTH_TOKEN: "twilio_auth_token_123",
        TWILIO_FROM_NUMBER: "+14155550100",
      },
      fetchFn: (_input, init) => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        const params = new URLSearchParams(bodyStr);
        const twiml = params.get("Twiml") ?? "";
        capturedVoiceBodies.push(twiml);
        return Promise.resolve(
          new Response(JSON.stringify({ sid: "CA_VOICE_001", status: "queued", twiml }), {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "pass7-deployed-token-32-chars!!",
      paidAdapters: mockAdapters,
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: hashKey,
        MARKETING_LIVE_BILLING: "1",
        STRIPE_WEBHOOK_SECRET: stripeSecret,
        LUMA_WEBHOOK_SECRET: whSecret,
        MARKETING_WEBHOOK_SECRET: whSecret,
        MARKETING_GMAIL_ACCOUNT: "ops@gmail.com",
      },
    });
    const auth = {
      authorization: `Bearer ${srv.token}`,
      "content-type": "application/json",
    };

    try {
      // #15: Startup banner never logs raw bearer token in deployed env
      const prodBanner = formatMarketingStartupBanner(srv.url, srv.token, "postgres", {
        PLATFORM_ENV: "production",
      });
      expect(prodBanner).not.toContain(srv.token);
      expect(prodBanner).not.toContain("#token=");
      const devBanner = formatMarketingStartupBanner(srv.url, srv.token, "in-memory", {
        MARKETING_ENV: "dev",
        NODE_ENV: "test",
      });
      expect(devBanner).toContain(`#token=${srv.token}`);

      // #33: POST /api/simulate/launch blocked in deployed env
      const simLaunchRes = await fetch(`${srv.url}/api/simulate/launch`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ days: 5, quick: true }),
      });
      expect(simLaunchRes.status).toBe(403);
      expect(await simLaunchRes.json()).toMatchObject({ code: "SIM_DISABLED_IN_DEPLOYED_ENV" });

      // #11: POST /api/outreach gmail_review blocked in deployed env
      const human = await store.upsertHuman({
        handleOrEmailHmac: "local-only-h1",
        displayLabel: "Test",
        channel: "gmail_local",
        role: "venue",
        city: "nyc",
        contactEmail: "test@example.com",
      });
      const gmailRevRes = await fetch(`${srv.url}/api/outreach`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          campaignId: camp.id,
          agentId: "agent-operator",
          humanId: human.id,
          channel: "gmail_local",
          tier: 1,
          subject: "Hi",
          bodyText: "Body",
          delivery: "gmail_review",
        }),
      });
      expect(gmailRevRes.status).toBe(403);
      expect(await gmailRevRes.json()).toMatchObject({ code: "LOCAL_ONLY" });

      // #4: Deployed DTMF PIN speaks real 6-digit PIN to Twilio, strips pinHash/plaintextPinForVoice, redacts TwiML/PIN
      const cbIssueRes = await fetch(`${srv.url}/api/bd/${deal.id}/callback`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ businessPhone: "+12125550199" }),
      });
      expect(cbIssueRes.status).toBe(200);
      const cbIssueText = await cbIssueRes.text();
      const cbIssueJson = JSON.parse(cbIssueText) as {
        pinRedacted: boolean;
        expectedPin?: string;
        plaintextPinForVoice?: string;
        challenge: Record<string, unknown>;
        voiceCall?: Record<string, unknown>;
      };
      expect(cbIssueJson.pinRedacted).toBe(true);
      expect(cbIssueJson.expectedPin).toBeUndefined();
      expect(cbIssueJson.plaintextPinForVoice).toBeUndefined();
      expect(cbIssueJson.challenge.pinHash).toBeUndefined();
      expect(capturedVoiceBodies.length).toBe(1);
      expect(capturedVoiceBodies[0]).not.toContain("on file");
      const rawPinMatch = /\b(\d{6})\b/.exec(capturedVoiceBodies[0] ?? "");
      const spacedPinMatch = /\b(\d(?:,\s*\d){5})\b/.exec(capturedVoiceBodies[0] ?? "");
      const realPin = rawPinMatch?.[1] ?? (spacedPinMatch?.[1] ? spacedPinMatch[1].replace(/[^0-9]/g, "") : "");
      expect(realPin).toMatch(/^\d{6}$/);
      expect(cbIssueText).not.toContain(realPin);
      expect(cbIssueText.toLowerCase()).not.toContain("<twiml");

      // Verify the captured 6-digit PIN actually verifies via HMAC secret
      const cbVerifyRes = await fetch(`${srv.url}/api/bd/${deal.id}/callback`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ pin: realPin }),
      });
      expect(cbVerifyRes.status).toBe(200);
      expect(await cbVerifyRes.json()).toMatchObject({ verified: true });

      // #2: Social STOP webhook strips leading @ and suppresses BOTH bare and platform-qualified handle hashes
      const socialBody = JSON.stringify({ from_handle: "@optout_user", text: "STOP" });
      const socialSig = createHmac("sha256", whSecret).update(socialBody, "utf8").digest("hex");
      const socialRes = await fetch(`${srv.url}/api/webhooks/social/x`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-signature": socialSig },
        body: socialBody,
      });
      expect(socialRes.status).toBe(200);
      const bareHash = keyedContactHash("handle", "optout_user", { PLATFORM_HASH_KEY: hashKey })!;
      const qualHash = keyedContactHash("handle", "x:optout_user", { PLATFORM_HASH_KEY: hashKey })!;
      expect(await store.isContactSuppressed(bareHash)).not.toBeNull();
      expect(await store.isContactSuppressed(qualHash)).not.toBeNull();

      // #22: Stripe transfer.reversed rejects missing transferId and computes incremental delta (no double-refund)
      const tsSec = Math.floor(clock.now() / 1000);
      const missingIdBody = JSON.stringify({
        type: "transfer.reversed",
        data: { object: { amount: 5000, amount_reversed: 2000, metadata: { campaignId: camp.id } } },
      });
      const missingIdRes = await fetch(`${srv.url}/api/webhooks/stripe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(missingIdBody, stripeSecret, tsSec),
        },
        body: missingIdBody,
      });
      expect(missingIdRes.status).toBe(400);

      // Commit 5000 first so refunds reduce spentCents
      await store.authorizeSpend({
        campaignId: camp.id,
        adapterId: "stripe",
        tier: 3,
        amountCents: 5000,
        entryType: "commit",
        idempotencyKey: "seed-stripe-payout-tr1",
        externalRef: "tr_partial_1",
      });
      const rev1Body = JSON.stringify({
        type: "transfer.reversed",
        data: { object: { id: "tr_partial_1", amount: 5000, amount_reversed: 2000, metadata: { campaignId: camp.id } } },
      });
      expect(
        (
          await fetch(`${srv.url}/api/webhooks/stripe`, {
            method: "POST",
            headers: { "content-type": "application/json", "stripe-signature": signStripe(rev1Body, stripeSecret, tsSec) },
            body: rev1Body,
          })
        ).status,
      ).toBe(200);

      const rev2Body = JSON.stringify({
        type: "transfer.reversed",
        data: { object: { id: "tr_partial_1", amount: 5000, amount_reversed: 5000, metadata: { campaignId: camp.id } } },
      });
      expect(
        (
          await fetch(`${srv.url}/api/webhooks/stripe`, {
            method: "POST",
            headers: { "content-type": "application/json", "stripe-signature": signStripe(rev2Body, stripeSecret, tsSec) },
            body: rev2Body,
          })
        ).status,
      ).toBe(200);
      // Replay of rev2 should refund 0
      expect(
        (
          await fetch(`${srv.url}/api/webhooks/stripe`, {
            method: "POST",
            headers: { "content-type": "application/json", "stripe-signature": signStripe(rev2Body, stripeSecret, tsSec) },
            body: rev2Body,
          })
        ).status,
      ).toBe(200);
      const stripeRefunds = (await store.listBudgetEntries({ campaignId: camp.id, entryType: "refund" }))
        .filter((e) => e.adapterId === "stripe" && e.externalRef === "tr_partial_1");
      expect(stripeRefunds.map((e) => e.amountCents)).toEqual([2000, 3000]);

      // #34: Luma webhook hashes raw user_email PII in guestId
      const lumaBody = JSON.stringify({
        data: { event_api_id: "evt_luma_pii", user_email: "raw-pii@example.com", campaignId: camp.id },
      });
      const lumaSig = createHmac("sha256", whSecret).update(lumaBody, "utf8").digest("hex");
      const lumaRes = await fetch(`${srv.url}/api/webhooks/luma`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-luma-signature": lumaSig },
        body: lumaBody,
      });
      expect(lumaRes.status).toBe(200);
      const lumaJson = (await lumaRes.json()) as { guestId: string };
      expect(lumaJson.guestId).not.toContain("raw-pii@example.com");
      expect(lumaJson.guestId).toMatch(/^guest:[0-9a-f]+$/);
    } finally {
      await srv.stop();
    }
  });

  test("Pass7 #10/#16/#31/#32/#27/#39: VIP draft+LeakGuard+follow-up, antifraud smsPumpingRiskScore block, BD offer cap+kit/send wiring, video PATCH+publish platforms, and GameSession chaos/timer queue", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    const camp = await store.createCampaign({
      slug: "pass7-routes-camp",
      name: "Pass7 Routes Campaign",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: true,
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
    });
    const deal = await store.createBdDeal({
      campaignId: camp.id,
      city: "nyc",
      venueName: "Bleecker Coffee",
      vertical: "ntwrk",
      contactEmail: "owner@bleecker.example",
      businessPhone: "+12125550144",
      offeredCents: 15_000,
    });
    const vip = await store.createVipProspect({
      campaignId: camp.id,
      city: "nyc",
      name: "Jordan Founder",
      archetype: "founder",
      publicSource: "manual",
      contactEmail: "jordan@founder.example",
      inviteDraft: "Saw your recent NYC AI salon recap — would love to invite you to an intimate 6-person founders table in SoHo next Thursday.",
      status: "invited",
    });

    const liveEmailCalls: string[] = [];
    const customPaidAdapters = createPaidAdapterRegistry({
      store,
      clock,
      env: {
        MARKETING_ENV: "dev",
        NODE_ENV: "test",
        MARKETING_LIVE_BILLING: "1",
        MARKETING_LIVE_SEND: "1",
        RESEND_API_KEY: "re_test_key",
        TWILIO_ACCOUNT_SID: "AC_TEST_AF",
        TWILIO_AUTH_TOKEN: "twilio_token_af",
      },
      fetchFn: (input) => {
        const u = requestUrlString(input);
        if (u.includes("resend.com")) {
          liveEmailCalls.push(u);
          return Promise.resolve(
            new Response(JSON.stringify({ id: `re_live_${liveEmailCalls.length}` }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (u.includes("lookups.twilio.com")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                line_type_intelligence: { type: "mobile", carrier_name: "AT&T" },
                sms_pumping_risk: { sms_pumping_risk_score: 88 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ id: "mock_id" }), { status: 200 }));
      },
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: "pass7-routes-token-32-chars-min!",
      paidAdapters: customPaidAdapters,
      env: {
        MARKETING_ENV: "dev",
        NODE_ENV: "test",
        MARKETING_LIVE_BILLING: "1",
        MARKETING_LIVE_SEND: "1",
        PLATFORM_HASH_KEY: "pass7-routes-hash-key-32bytes!!!",
        TWILIO_ACCOUNT_SID: "AC_TEST_AF",
        TWILIO_AUTH_TOKEN: "twilio_token_af",
        RESEND_API_KEY: "re_test_key",
      },
    });
    const auth = { authorization: `Bearer ${srv.token}`, "content-type": "application/json" };

    try {
      // #10a: VIP send with mode:"draft" MUST NOT call live email adapter
      const vipDraftRes = await fetch(`${srv.url}/api/vips/${vip.id}/send`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          transport: "smtp",
          mode: "draft",
          subject: "Quick NYC founders intro",
          body: "Loved your talk on distributed systems in NYC — happy to intro you to a hardware founder in SoHo for a quick coffee.",
        }),
      });
      expect(vipDraftRes.status).toBe(200);
      expect(liveEmailCalls.length).toBe(0);

      // #10a: VIP send runs LeakGuard and blocks leaked secret/credential strings
      const vipLeakRes = await fetch(`${srv.url}/api/vips/${vip.id}/send`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          transport: "smtp",
          mode: "draft",
          subject: "Intro",
          body: "Here is our internal key sk-proj-1234567890abcdefghijklmnop for testing.",
        }),
      });
      expect(vipLeakRes.status).toBe(403);
      expect(await vipLeakRes.json()).toMatchObject({ blocked: true });

      // #10b: VIP Day-14 follow-up with send:true, forceDryRun:false wires paidAdapters (no no_email_transport_configured)
      clock.advance(15 * 86_400_000);
      const vipFuRes = await fetch(`${srv.url}/api/vips/${vip.id}/follow-up`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ send: true, forceDryRun: false, mode: "send" }),
      });
      const vipFuJson = (await vipFuRes.json()) as { ok: boolean; dispatch?: { reason?: string } };
      expect(vipFuJson.dispatch?.reason).not.toBe("no_email_transport_configured");

      // #16: POST /api/antifraud blocks mobile phone when Twilio sms_pumping_risk_score >= 75 (phoneLookup.blocked === true)
      const afRes = await fetch(`${srv.url}/api/antifraud`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          campaignId: camp.id,
          personKey: "af-high-pumping-risk",
          phoneE164: "+12125550777",
          phoneLineType: "postpaid",
          vestingTier: 2,
          amountCents: 200,
        }),
      });
      expect(afRes.status).toBe(403);
      expect(await afRes.json()).toMatchObject({
        claim: { status: "rejected" },
        phoneLookup: { blocked: true, smsPumpingRiskScore: 88 },
      });

      // #31a: PATCH /api/bd/:id enforces maxVenueOfferCents ($250 / 25,000 cents)
      const bdCapRes = await fetch(`${srv.url}/api/bd/${deal.id}`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ offeredCents: 100_000 }),
      });
      expect(bdCapRes.status).toBe(403);
      expect(await bdCapRes.json()).toMatchObject({ code: "BD_OFFER_CAP_EXCEEDED" });

      // #31b: POST /api/bd/:id/send wires paidAdapters in non-local mode (no no_email_transport_configured)
      const bdSendRes = await fetch(`${srv.url}/api/bd/${deal.id}/send`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ forceDryRun: false, mode: "send" }),
      });
      const bdSendJson = (await bdSendRes.json()) as { ok: boolean; reason?: string };
      expect(bdSendJson.reason).not.toBe("no_email_transport_configured");

      // #31c & #32a: Video PATCH enforces ftcDisclosed & re-lints; publish maps instagram_reels & rejects youtube_shorts
      const vidReelsRes = await fetch(`${srv.url}/api/videos`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          campaignId: camp.id,
          title: "SoHo Coffee Tables",
          videoUrl: "https://cdn.example/reel.mp4",
          platform: "instagram_reels",
          hook: "Skip loud mixers in SoHo #Ad",
          script: "Small 6-person adult coffee tables in NYC via ntwrk.party #Ad",
          ftcDisclosed: true,
          stage: "script",
        }),
      });
      expect(vidReelsRes.status).toBe(201);
      const { asset: reelsAsset } = (await vidReelsRes.json()) as { asset: { id: string } };
      await fetch(`${srv.url}/api/videos/${reelsAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "voice_render", personaId: "operator" }),
      });
      await fetch(`${srv.url}/api/videos/${reelsAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "qa", personaId: "operator" }),
      });
      const reelsPubRes = await fetch(`${srv.url}/api/videos/${reelsAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "published", personaId: "operator", qaApproved: true }),
      });
      expect(reelsPubRes.status).toBe(202);
      expect(await reelsPubRes.json()).toMatchObject({
        asset: { stage: "qa" },
        publishReceipt: { platform: "instagram", mode: "dry_run" },
      });

      await store.updateVideoAsset(reelsAsset.id, { stage: "published" });
      const clearFtcRes = await fetch(`${srv.url}/api/videos/${reelsAsset.id}`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ ftcDisclosed: false }),
      });
      expect(clearFtcRes.status).toBe(403);
      expect(await clearFtcRes.json()).toMatchObject({ code: "FTC_DISCLOSURE_REQUIRED" });

      // PATCH published video re-lints script edits
      const badScriptRes = await fetch(`${srv.url}/api/videos/${reelsAsset.id}`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ script: "DM me your secret password sk-proj-1234567890abcdefghijklmnop" }),
      });
      expect(badScriptRes.status).toBe(400);
      expect(await badScriptRes.json()).toMatchObject({ code: "VIDEO_LINT_FAILED" });

      // youtube_shorts now publishes natively to youtube_shorts instead of falling back to tiktok
      const vidYtRes = await fetch(`${srv.url}/api/videos`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          campaignId: camp.id,
          title: "NYC Coffee Shorts",
          videoUrl: "https://cdn.example/reel.mp4",
          platform: "youtube_shorts",
          hook: "Small local coffee tables #Ad",
          script: "Meet 5 real adults over coffee in SoHo via ntwrk.party #Ad",
          ftcDisclosed: true,
          stage: "script",
        }),
      });
      const { asset: ytAsset } = (await vidYtRes.json()) as { asset: { id: string } };
      await fetch(`${srv.url}/api/videos/${ytAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "voice_render", personaId: "operator" }),
      });
      await fetch(`${srv.url}/api/videos/${ytAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "qa", personaId: "operator" }),
      });
      const ytPubRes = await fetch(`${srv.url}/api/videos/${ytAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "published", personaId: "operator", qaApproved: true }),
      });
      expect(ytPubRes.status).toBe(202);
      expect(await ytPubRes.json()).toMatchObject({
        asset: { stage: "qa" },
        publishReceipt: { platform: "youtube_shorts", mode: "dry_run" },
      });

      // Unsupported publish platform (e.g. snapchat) fails closed with 400 instead of silently routing to tiktok
      const unsupportedAsset = await store.createVideoAsset({
        campaignId: camp.id,
        title: "NYC Coffee Snap",
        platform: "snapchat",
        hook: "Small local coffee tables #Ad",
        script: "Meet 5 real adults over coffee in SoHo via ntwrk.party #Ad",
        ftcDisclosed: true,
        stage: "qa",
      });
      const unsupportedPubRes = await fetch(`${srv.url}/api/videos/${unsupportedAsset.id}/stage`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ stage: "published", personaId: "operator", qaApproved: true }),
      });
      expect(unsupportedPubRes.status).toBe(400);
      expect(await unsupportedPubRes.json()).toMatchObject({ code: "UNSUPPORTED_PUBLISH_PLATFORM" });
    } finally {
      await srv.stop();
    }

    // #27 & #39: MarketingGameSession chaos controls (latency, service:"all" -> "*", services[] fan-out) + serialized timer/reset queue
    const session = new MarketingGameSession({ clock, seed: 19, env: { MARKETING_ENV: "dev", NODE_ENV: "test" } });
    try {
      const r1 = await session.dispatchCommand({
        type: "trigger_chaos",
        id: "meta_ads_latency",
        service: "meta_ads",
        probability: 0.8,
        faultKind: "latency",
      });
      expect(r1.ok).toBe(true);
      const r2 = await session.dispatchCommand({
        type: "trigger_chaos",
        id: "core_backlog",
        service: "all",
        probability: 0.8,
        faultKind: "latency",
        medianMs: 15,
      });
      expect(r2.ok).toBe(true);
      const r3 = await session.dispatchCommand({
        type: "trigger_chaos",
        id: "rate_limit_spike",
        services: ["x", "instagram", "tiktok"],
        probability: 0.7,
        faultKind: "rate_limit_spike",
      });
      expect(r3.ok).toBe(true);

      const activeChaos = r3.state.snapshot.activeChaos;
      expect(activeChaos.find((c) => c.id === "meta_ads_latency")).toMatchObject({
        service: "meta_ads",
        fault: { kind: "latency" },
      });
      expect(activeChaos.find((c) => c.id === "core_backlog")).toMatchObject({
        service: "*",
        fault: { kind: "latency", medianMs: 15 },
      });
      expect(activeChaos.map((c) => c.id)).toEqual(
        expect.arrayContaining(["rate_limit_spike-x", "rate_limit_spike-instagram", "rate_limit_spike-tiktok"]),
      );
      await session.dispatchCommand({ type: "clear_chaos" });

      // Serialized play + concurrent step + reset_scenario must not race or throw
      await session.dispatchCommand({ type: "play" });
      const [stepOut, resetOut] = await Promise.all([
        session.dispatchCommand({ type: "step", step: "+15m" }),
        session.dispatchCommand({ type: "reset_scenario", scenarioId: "city_launch" }),
      ]);
      expect(stepOut.ok).toBe(true);
      expect(resetOut.ok).toBe(true);
      expect(resetOut.state.snapshot.paused).toBe(true);
    } finally {
      await session.stop();
    }
  });
});
