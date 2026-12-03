import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { AdAdapterRegistry, type AdPlatform } from "../src/adapters/ads.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

interface SeenCall {
  url: string;
  method: string;
  body: unknown;
}

function stubFetch(calls: SeenCall[], status = 200, payload: unknown = { ok: true }) {
  return ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : init?.body ?? undefined,
    });
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as never;
}

const MOCK_ENV = { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311" };

describe("AdAdapterRegistry pause/resume actually calls the platform", () => {
  test("meta pause POSTs the campaign id with status PAUSED", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls),
    });
    const res = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: "meta_c_1",
      accountId: "act_9",
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("mock_http");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4311/ads/meta/v21.0/meta_c_1");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({ status: "PAUSED" });
  });

  test("meta resume POSTs the campaign id with status ACTIVE", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls),
    });
    const res = await registry.resumeCampaign({
      platform: "meta_ads",
      externalCampaignId: "meta_c_1",
      accountId: "act_9",
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ status: "ACTIVE" });
  });

  test("google pause mutates the campaign resource with an update op", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls, 200, { results: [{ resourceName: "customers/123/campaigns/gads_c_1" }] }),
    });
    const res = await registry.pauseCampaign({
      platform: "google_ads",
      externalCampaignId: "customers/123/campaigns/gads_c_1",
      accountId: "123",
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4311/ads/google/v18/customers/123/campaigns:mutate");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      operations: [
        {
          update: { resourceName: "customers/123/campaigns/gads_c_1", status: "PAUSED" },
          updateMask: "status",
        },
      ],
    });
  });

  test("google resume sends ENABLED, not ACTIVE", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls, 200, { results: [{ resourceName: "customers/123/campaigns/gads_c_1" }] }),
    });
    const res = await registry.resumeCampaign({
      platform: "google_ads",
      externalCampaignId: "customers/123/campaigns/gads_c_1",
      accountId: "123",
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      operations: [
        {
          update: { resourceName: "customers/123/campaigns/gads_c_1", status: "ENABLED" },
          updateMask: "status",
        },
      ],
    });
  });

  test("tiktok pause calls the status-update endpoint with operation_status DISABLE", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls, 200, { code: 0, message: "OK", data: {} }),
    });
    const res = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: "ttads_c_1",
      accountId: "adv_7",
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4311/ads/tiktok/open_api/v1.3/campaign/status/update/");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      advertiser_id: "adv_7",
      campaign_ids: ["ttads_c_1"],
      operation_status: "DISABLE",
    });
  });

  test("tiktok HTTP 200 with a non-zero code is a failure, not a pause", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls, 200, { code: 40002, message: "No permission to operate campaign", data: {} }),
    });
    const res = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: "ttads_c_1",
      accountId: "adv_7",
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("40002");
    expect(calls).toHaveLength(1);
  });

  test("reddit pause PATCHes configured_status", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls),
    });
    const res = await registry.pauseCampaign({
      platform: "reddit_ads",
      externalCampaignId: "rdads_c_1",
      accountId: "acct_3",
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4311/ads/reddit/api/v3/ad_accounts/acct_3/campaigns/rdads_c_1");
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.body).toEqual({ data: { configured_status: "PAUSED" } });
  });

  test("x resume PUTs entity_status ACTIVE", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls),
    });
    const res = await registry.resumeCampaign({
      platform: "x_ads",
      externalCampaignId: "xads_c_1",
      accountId: "acct_5",
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4311/ads/x/12/accounts/acct_5/campaigns/xads_c_1");
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.body).toEqual({ entity_status: "ACTIVE" });
  });

  test("a platform 500 is reported as a failure, not a success", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: MOCK_ENV,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls, 500, { error: "boom" }),
    });
    const res = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: "meta_c_1",
      accountId: "act_9",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(500);
    expect(calls).toHaveLength(1);
  });

  test("dry-run mode still makes no call and reports dry_run", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: { NODE_ENV: "test" },
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls),
    });
    const res = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: "meta_c_1",
      accountId: "act_9",
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("dry_run");
    expect(calls).toHaveLength(0);
  });

  test("live mode hits the real Graph API host for meta", async () => {
    const calls: SeenCall[] = [];
    const registry = new AdAdapterRegistry({
      env: { NODE_ENV: "test", META_ADS_ACCESS_TOKEN: "tok-live", MARKETING_LIVE_BILLING: "1" },
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
      fetchFn: stubFetch(calls, 200, { id: "123", success: true, status: "PAUSED" }),
    });
    const res = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: "123",
      accountId: "act_9",
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("live");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://graph.facebook.com/v21.0/123");
    expect(calls[0]?.body).toEqual({ status: "PAUSED" });
  });

  test("every platform issues exactly one platform call on pause", async () => {
    const platforms: AdPlatform[] = ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"];
    for (const platform of platforms) {
      const calls: SeenCall[] = [];
      const registry = new AdAdapterRegistry({
        env: MOCK_ENV,
        clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
        fetchFn: stubFetch(calls),
      });
      const res = await registry.pauseCampaign({
        platform,
        externalCampaignId: "camp_1",
        accountId: "acct_1",
      });
      expect(res.ok).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });
});

describe("pause/resume route keeps the stored status on platform failure", () => {
  const ROUTE_TOKEN = "ad-route-test-bearer-token";
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  let calls: SeenCall[];
  let pauseStatus = 200;
  let pausePayload: unknown = { code: 0, message: "OK", data: {} };

  // The stub answers the launch create with a fixed external id and answers
  // every status-update call with the configured pauseStatus/pausePayload.
  function routeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push({
      url,
      method,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : init?.body ?? undefined,
    });
    // Every status-update call answers with the configured pauseStatus /
    // pausePayload, whatever its platform shape: TikTok posts to
    // /campaign/status/update/, Reddit PATCHes the campaign resource and
    // X PUTs it. (The launch create is a POST to the collection, so it
    // never matches and still succeeds.)
    if (
      url.includes("/campaign/status/update/") ||
      ((method === "PATCH" || method === "PUT") && url.includes("/campaigns/"))
    ) {
      return Promise.resolve(
        new Response(JSON.stringify(pausePayload), {
          status: pauseStatus,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ code: 0, message: "OK", data: { id: "route_c_1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }

  async function startRouteServer(): Promise<string> {
    const clock = new SimClock(Date.parse("2026-12-03T18:00:00Z"));
    store = new MemoryMarketingStore({ clock, hashKey: "ad-route-test-hash-key-32bytes" });
    const seeded = await store.createCampaign({
      slug: "ad-route-test-nyc",
      name: "Ad Route Test NYC",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 500_000,
      dailyCapCents: 100_000,
      maxTaskCents: 50_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const adAdapters = new AdAdapterRegistry({ env: MOCK_ENV, clock, fetchFn: routeFetch });
    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: ROUTE_TOKEN,
      adAdapters,
      env: { ...MOCK_ENV, MARKETING_ENV: "dev" },
    });
    return seeded.id;
  }

  async function launchReddit(campaignId: string): Promise<string> {
    const createRes = await fetch(`${server.url}/api/ads/campaigns`, {
      method: "POST",
      headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        platform: "reddit",
        appId: "ntwrk",
        city: "nyc",
        name: "Route test reddit launch",
        dailyBudgetCents: 2500,
        destinationUrl: "https://ntwrk.party/nyc",
        campaignId,
        accountId: "acct_42",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: boolean; campaign: { id: string; status: string } };
    expect(created.ok).toBe(true);
    expect(created.campaign.status).toBe("active");
    return created.campaign.id;
  }

  test("a platform 500 on pause leaves the stored campaign active", async () => {
    calls = [];
    pauseStatus = 500;
    pausePayload = { code: 500, message: "boom", data: {} };
    const campaignId = await startRouteServer();
    try {
      const adId = await launchReddit(campaignId);
      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/pause`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(500);
      const paused = (await pauseRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(paused.ok).toBe(false);
      // The guard, not the adapter, is what keeps the stored status: with
      // the `if (!result.ok)` check removed this assertion fails.
      expect(paused.campaign.status).toBe("active");
      const listRes = await fetch(`${server.url}/api/ads/campaigns`, {
        headers: { authorization: `Bearer ${ROUTE_TOKEN}` },
      });
      const listed = (await listRes.json()) as { campaigns: Array<{ id: string; status: string }> };
      expect(listed.campaigns.find((c) => c.id === adId)?.status).toBe("active");
      // The pause still went to the account the launch used, not act_default.
      const pauseCall = calls.find((c) => c.method === "PATCH");
      expect(pauseCall?.url).toContain("/ad_accounts/acct_42/campaigns/route_c_1");
    } finally {
      await server.stop();
    }
  });

  test("a successful pause reaches the account the launch used", async () => {
    calls = [];
    pauseStatus = 200;
    pausePayload = { code: 0, message: "OK", data: {} };
    const campaignId = await startRouteServer();
    try {
      const adId = await launchReddit(campaignId);
      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/pause`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(200);
      const paused = (await pauseRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(paused.ok).toBe(true);
      expect(paused.campaign.status).toBe("paused");
      const pauseCall = calls.find((c) => c.method === "PATCH");
      expect(pauseCall?.url).toBe(
        "http://127.0.0.1:4311/ads/reddit/api/v3/ad_accounts/acct_42/campaigns/route_c_1",
      );
    } finally {
      await server.stop();
    }
  });

  test("a successful resume reaches the account the launch used", async () => {
    calls = [];
    pauseStatus = 200;
    pausePayload = { code: 0, message: "OK", data: {} };
    const campaignId = await startRouteServer();
    try {
      const adId = await launchReddit(campaignId);
      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/pause`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(200);
      const paused = (await pauseRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(paused.ok).toBe(true);
      expect(paused.campaign.status).toBe("paused");
      const resumeRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/resume`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(resumeRes.status).toBe(200);
      const resumed = (await resumeRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(resumed.ok).toBe(true);
      expect(resumed.campaign.status).toBe("active");
      // The pause test cannot catch a resume that drops the account: this
      // pins the resume call itself, not just the stored status.
      const resumeCall = calls.find((c) => {
        const body = c.body as { data?: { configured_status?: unknown } };
        return c.method === "PATCH" && body.data?.configured_status === "ACTIVE";
      });
      expect(resumeCall?.url).toBe(
        "http://127.0.0.1:4311/ads/reddit/api/v3/ad_accounts/acct_42/campaigns/route_c_1",
      );
    } finally {
      await server.stop();
    }
  });
});
