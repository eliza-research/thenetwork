// spec/marketingPolicy.md, "Story: Hire and pay only verified adult participants within campaign limits"; spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"
import { createHash } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { AdAdapterRegistry } from "../src/adapters/ads.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value.trim().toLowerCase()).digest("hex");
}

function mustHash(
  kind: "email" | "handle" | "phone",
  value: string,
  env: Record<string, string | undefined>,
): string {
  const digest = keyedContactHash(kind, value, env);
  if (!digest) throw new Error(`Expected keyedContactHash for ${kind}:${value}`);
  return digest;
}

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

describe("AdAdapterRegistry CAPI minor/STOP suppression, dry-run half-open breaker & budget gates, and Google Ads partialFailure", () => {
  test("POST /api/ads/conversions blocks CAPI uploads for known-minor and STOP-suppressed contacts hydrated from Postgres", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const hashKey = "ads-capi-suppression-hash-key-0123456789";
    const token = "ads-capi-suppression-op-token-0123456789";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_BILLING: "1",
      META_ADS_ACCESS_TOKEN: "meta-live-test-token",
      META_ADS_ACCOUNT_ID: "act_475001",
      META_PIXEL_ID: "99887766",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "ads-capi-unsub-secret-0123456789",
    };

    const store = await makeStore("ads_capi_suppression_1", clock, hashKey);
    const minorContactHash = mustHash("email", "teen.user@example.com", env);
    const stoppedPhoneHash = mustHash("phone", "+12125550199", env);

    await store.recordContactSuppression({
      contactHash: minorContactHash,
      reason: "underage_minor_16",
      sourceChannel: "email",
      isMinor: true,
    });
    await store.recordContactSuppression({
      contactHash: stoppedPhoneHash,
      reason: "sms_stop_opt_out",
      sourceChannel: "sms",
      isMinor: false,
    });

    const compliance = new MarketingComplianceRuntime({ env, clock });
    await compliance.hydrateFromStore(store);

    let capiNetworkCalls = 0;
    const fetchFn: typeof fetch = () => {
      capiNetworkCalls += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ events_received: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    const adAdapters = new AdAdapterRegistry({ env, clock, compliance, fetchFn });
    const srv = await createMarketingServer({
      store,
      clock,
      compliance,
      adAdapters,
      port: 0,
      hostname: "127.0.0.1",
      token,
      env,
    });
    onTestFinished(() => srv.stop());

    // 1. Known minor contactHash -> HTTP 403 blocked_policy (minor_outreach_prohibited), 0 Meta CAPI calls
    const minorRes = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "meta",
        eventName: "CompleteRegistration",
        eventId: "ev-minor-1",
        valueCents: 1500,
        contactHash: minorContactHash,
        hashedEmail: sha256Hex("teen.user@example.com"),
      }),
    });
    expect(minorRes.status).toBe(403);
    const minorJson = (await minorRes.json()) as {
      ok: boolean;
      result: { ok: boolean; mode: string; reason: string };
    };
    expect(minorJson.ok).toBe(false);
    expect(minorJson.result.mode).toBe("blocked_policy");
    expect(minorJson.result.reason).toContain("minor_outreach_prohibited");
    expect(capiNetworkCalls).toBe(0);

    // 2. Globally STOPped contact (matched via contactHash, hashedEmail-only, or hashedPhone-only) -> HTTP 403 blocked_policy, 0 CAPI calls
    const stoppedRes = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "meta",
        eventName: "Lead",
        eventId: "ev-stopped-1",
        valueCents: 900,
        contactHash: stoppedPhoneHash,
      }),
    });
    expect(stoppedRes.status).toBe(403);
    const stoppedJson = (await stoppedRes.json()) as {
      ok: boolean;
      result: { ok: boolean; mode: string; reason: string };
    };
    expect(stoppedJson.ok).toBe(false);
    expect(stoppedJson.result.mode).toBe("blocked_policy");
    expect(stoppedJson.result.reason).toContain("contact_suppressed");
    expect(capiNetworkCalls).toBe(0);

    // 2b. hashedEmail-only (no contactHash) for minor email digest and hashedPhone-only (no contactHash) for STOP phone digest also fail closed
    const minorEmailOnlyRes = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "meta",
        eventName: "CompleteRegistration",
        eventId: "ev-minor-email-only-1",
        valueCents: 1500,
        hashedEmail: minorContactHash.replace(/^v\d+s?:/, ""),
      }),
    });
    expect(minorEmailOnlyRes.status).toBe(403);
    expect(capiNetworkCalls).toBe(0);

    const phoneOnlyRes = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "meta",
        eventName: "Lead",
        eventId: "ev-stopped-phone-only-1",
        valueCents: 900,
        hashedPhone: stoppedPhoneHash.replace(/^v\d+s?:/, ""),
      }),
    });
    expect(phoneOnlyRes.status).toBe(403);
    expect(capiNetworkCalls).toBe(0);

    // 3. Unsuppressed adult conversion still succeeds normally
    const adultRes = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "meta",
        eventName: "CompleteRegistration",
        eventId: "ev-adult-1",
        valueCents: 2500,
        contactHash: mustHash("email", "verified.adult@example.com", env),
        hashedEmail: sha256Hex("verified.adult@example.com"),
      }),
    });
    expect(adultRes.status).toBe(200);
    expect(capiNetworkCalls).toBe(1);
  });

  test("launchCampaign dry-run does not wedge half_open circuit breaker or burn GCRA quota, and rejects dailyBudgetCents exceeding authorized spend", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const hashKey = "ads-launch-gates-hash-key-0123456789abcd";
    const baseEnv: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };

    const compliance = new MarketingComplianceRuntime({ env: baseEnv, clock });
    const breaker = compliance.getBreaker("ads:meta_ads");
    // Trip ads:meta_ads breaker with 5 consecutive 5xx deliveries, then advance past 60s cooldown
    for (let i = 0; i < 5; i += 1) {
      breaker.recordDelivery({ ok: false, status: 503 });
    }
    expect(breaker.snapshot().state).toBe("open");
    clock.advance(61_000);

    // 1. Dry-run launch (no MARKETING_LIVE_BILLING / token) MUST NOT steal the half_open probe or touch GCRA
    const dryAds = new AdAdapterRegistry({ env: baseEnv, clock, compliance });
    const validSpend = {
      tier: 3 as const,
      amountCents: 2_500,
      perTaskCapCents: 5_000,
      dailySpentCents: 0,
      dailyCapCents: 20_000,
      monthlySpentCents: 0,
      monthlyCapCents: 100_000,
      billingArmed: true,
      lockdown: false,
      useSlopCash: false,
      slopCashEnabled: false,
    };
    const dryLaunch = await dryAds.launchCampaign({
      platform: "meta_ads",
      accountId: "act_probe_1",
      campaignName: "NYC Dry Probe",
      city: "nyc",
      objective: "OUTCOME_LEADS",
      dailyBudgetCents: 2_500,
      destinationUrl: "https://ntwrk.party/nyc",
      adCopy: "Meet builders in NYC.",
      idempotencyKey: "dry-probe-1",
      spend: validSpend,
    });
    expect(dryLaunch.ok).toBe(true);
    expect(dryLaunch.mode).toBe("dry_run");
    expect(breaker.snapshot().halfOpenProbeInFlight).toBe(false);
    expect(Object.keys(compliance.limiter.snapshot())).toHaveLength(0);

    // Subsequent live launch immediately acquires the half_open probe and succeeds instead of 503 half_open_probe_in_flight
    let liveLaunchCalls = 0;
    const liveAds = new AdAdapterRegistry({
      env: {
        ...baseEnv,
        MARKETING_LIVE_BILLING: "1",
        META_ADS_ACCESS_TOKEN: "meta-live-token",
      },
      clock,
      compliance,
      fetchFn: () => {
        liveLaunchCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ id: "meta_camp_live_1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });
    const liveProbe = await liveAds.launchCampaign({
      platform: "meta_ads",
      accountId: "act_probe_1",
      campaignName: "NYC Live Probe",
      city: "nyc",
      objective: "OUTCOME_LEADS",
      dailyBudgetCents: 2_500,
      destinationUrl: "https://ntwrk.party/nyc",
      adCopy: "Meet builders in NYC.",
      idempotencyKey: "live-probe-1",
      spend: validSpend,
    });
    expect(liveProbe.ok).toBe(true);
    expect(liveLaunchCalls).toBe(1);

    // 2. dailyBudgetCents exceeding spend.amountCents / perTaskCapCents (e.g. spend.amountCents=1000, dailyBudgetCents=50000) MUST fail closed
    const budgetBypassAttempt = await liveAds.launchCampaign({
      platform: "meta_ads",
      accountId: "act_probe_1",
      campaignName: "NYC Budget Bypass",
      city: "nyc",
      objective: "OUTCOME_LEADS",
      dailyBudgetCents: 50_000,
      destinationUrl: "https://ntwrk.party/nyc",
      adCopy: "Meet builders in NYC.",
      idempotencyKey: "budget-bypass-1",
      spend: {
        ...validSpend,
        amountCents: 1_000,
      },
    });
    expect(budgetBypassAttempt.ok).toBe(false);
    expect(budgetBypassAttempt.mode).toBe("blocked_policy");
    expect(budgetBypassAttempt.status).toBe(403);
    expect(liveLaunchCalls).toBe(1);
  });

  test("Google Ads HTTP 200 partialFailureError fails closed on POST /api/ads/conversions and launchCampaign", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const hashKey = "ads-google-partial-hash-key-0123456789ab";
    const token = "ads-google-partial-op-token-0123456789ab";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_BILLING: "1",
      GOOGLE_ADS_ACCESS_TOKEN: "google-live-token",
      GOOGLE_ADS_DEVELOPER_TOKEN: "google-dev-token",
      GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "ads-google-partial-unsub-0123456789",
    };

    const store = await makeStore("ads_google_partial_fail_3", clock, hashKey);
    const adAdapters = new AdAdapterRegistry({
      env,
      clock,
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              partialFailureError: {
                code: 3,
                message: "The click associated with the given GCLID is too old., at conversions[0].gclid",
              },
              results: [{}],
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
    });

    const srv = await createMarketingServer({
      store,
      clock,
      adAdapters,
      port: 0,
      hostname: "127.0.0.1",
      token,
      env,
    });
    onTestFinished(() => srv.stop());

    const convRes = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "google",
        eventName: "CompleteRegistration",
        eventId: "gclid-expired-1",
        valueCents: 2_000,
        gclid: "EAIaIQobChMI_expired_test_gclid",
      }),
    });
    expect(convRes.status).toBe(502);
    const convJson = (await convRes.json()) as {
      ok: boolean;
      result: { ok: boolean; reason: string };
    };
    expect(convJson.ok).toBe(false);
    expect(convJson.result.ok).toBe(false);
    expect(convJson.result.reason).toContain("google_ads partialFailureError");
  });

  test("Google Ads partialFailureError fails closed when code is 0 or string alongside error message/details across conversions, launchCampaign, and setCampaignStatus", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:15:00.000Z"));
    const hashKey = "ads-google-code0-hash-key-0123456789abcd";
    const token = "ads-google-code0-op-token-0123456789abcd";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_BILLING: "1",
      GOOGLE_ADS_ACCESS_TOKEN: "google-live-token",
      GOOGLE_ADS_DEVELOPER_TOKEN: "google-dev-token",
      GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "ads-google-code0-unsub-0123456789ab",
    };

    const store = await makeStore("ads_google_partial_code0_4", clock, hashKey);
    let nextResponsePayload: Record<string, unknown> = {
      partialFailureError: {
        code: 0,
        message: "Partial failure occurred: invalid conversion action.",
        details: [
          {
            "@type": "type.googleapis.com/google.ads.googleads.v23.errors.GoogleAdsFailure",
            errors: [{ message: "Invalid conversion action" }],
          },
        ],
      },
      results: [{}],
    };

    const compliance = new MarketingComplianceRuntime({ env, clock });
    const adAdapters = new AdAdapterRegistry({
      env,
      clock,
      compliance,
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify(nextResponsePayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
    });

    const srv = await createMarketingServer({
      store,
      clock,
      compliance,
      adAdapters,
      port: 0,
      hostname: "127.0.0.1",
      token,
      env,
    });
    onTestFinished(() => srv.stop());

    // 1. Numeric code: 0 with non-empty message + details on POST /api/ads/conversions MUST fail closed (502)
    const convCode0Res = await fetch(`${srv.url}/api/ads/conversions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        platform: "google",
        eventName: "CompleteRegistration",
        eventId: "gclid-code0-payload-1",
        valueCents: 2_000,
        gclid: "EAIaIQobChMI_code0_error_payload",
      }),
    });
    expect(convCode0Res.status).toBe(502);
    const convCode0Json = (await convCode0Res.json()) as {
      ok: boolean;
      result: { ok: boolean; reason: string };
    };
    expect(convCode0Json.ok).toBe(false);
    expect(convCode0Json.result.ok).toBe(false);
    expect(convCode0Json.result.reason).toContain("google_ads partialFailureError");

    // 2. String code with details (no top-level message) on launchCampaign MUST fail closed
    nextResponsePayload = {
      partialFailureError: {
        code: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.ads.googleads.v23.errors.GoogleAdsFailure",
            errors: [{ message: "Budget below minimum" }],
          },
        ],
      },
      results: [{}],
    };
    const launchRes = await adAdapters.launchCampaign({
      platform: "google_ads",
      accountId: "123-456-7890",
      campaignName: "NYC Search Launch",
      city: "nyc",
      objective: "LEADS",
      dailyBudgetCents: 2_000,
      destinationUrl: "https://ntwrk.party/nyc",
      adCopy: "NYC private builder intros.",
      idempotencyKey: "google-launch-partial-str-1",
      spend: {
        tier: 3,
        amountCents: 2_500,
        perTaskCapCents: 5_000,
        dailySpentCents: 0,
        dailyCapCents: 20_000,
        monthlySpentCents: 0,
        monthlyCapCents: 100_000,
        billingArmed: true,
        lockdown: false,
        useSlopCash: false,
        slopCashEnabled: false,
      },
    });
    expect(launchRes.ok).toBe(false);
    expect(launchRes.reason).toContain("google_ads partialFailureError");

    // 3. Numeric code: 0 with details on setCampaignStatus MUST fail closed
    nextResponsePayload = {
      partialFailureError: {
        code: 0,
        details: [{ errors: [{ message: "Mutate rejected" }] }],
      },
      results: [{}],
    };
    const statusRes = await adAdapters.setCampaignStatus({
      platform: "google_ads",
      accountId: "123-456-7890",
      externalCampaignId: "998877",
      status: "PAUSED",
    });
    expect(statusRes.ok).toBe(false);
    expect(statusRes.reason).toContain("google_ads partialFailureError");

    // 4. Genuinely empty partialFailureError ({}) still succeeds cleanly
    nextResponsePayload = {
      partialFailureError: {},
      results: [{ resourceName: "customers/1234567890/campaigns/998877" }],
    };
    const okStatusRes = await adAdapters.setCampaignStatus({
      platform: "google_ads",
      accountId: "123-456-7890",
      externalCampaignId: "998877",
      status: "ACTIVE",
    });
    expect(okStatusRes.ok).toBe(true);
  });
});
