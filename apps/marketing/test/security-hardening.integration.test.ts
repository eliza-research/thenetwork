import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { startMockServices } from "../../../packages/mock-services/src/index.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import {
  isDeployedEnvironment,
  isExplicitDevOrTestEnvironment,
  resolveMockBaseUrl,
  resolveRuntimeEnvironment,
} from "../src/compliance-runtime.ts";
import { createMarketingServer } from "../src/server.ts";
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

    // 3. Loopback URL is allowed in explicit dev (PLATFORM_ENV=dev, NODE_ENV=test) with redirect:"error"
    const seen3: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const regDevLoopback = createPaidAdapterRegistry({
      store,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        NODE_ENV: "test",
        MARKETING_LIVE_BILLING: "1",
        FOUROVER_API_KEY: "fo_secret_key",
        FOUROVER_ENDPOINT: "http://127.0.0.1:49123/orders",
      },
      fetchFn: (input, init) => {
        seen3.push({ url: requestUrlString(input), redirect: init?.redirect });
        return Promise.resolve(new Response(JSON.stringify({ order_id: "fo-ord-3" }), { status: 200 }));
      },
    });
    const res3 = await regDevLoopback.execute("print_fliers", printInput, {
      spend: spendAuthFromCampaign(camp, 500, { env: { MARKETING_SLOP_CASH_ENABLED: "0" } }),
      idempotencyKey: "fo-ssrf-3",
      preferredProvider: "fourover",
    });
    expect(res3.ok, res3.reason).toBe(true);
    expect(seen3).toEqual([{ url: "http://127.0.0.1:49123/orders", redirect: "error" }]);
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
});
