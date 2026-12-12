import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  startMockServices,
  type MockServicesServer,
} from "../../../packages/mock-services/src/index.ts";
import { AdAdapterRegistry, type AdPlatform } from "../src/adapters/ads.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

interface TrafficEntry {
  method: string;
  path: string;
  status: number;
  service: string;
}

interface TwinAdCampaign {
  id: string;
  platform: AdPlatform;
  accountId: string;
  status: "ACTIVE" | "PAUSED";
}

const TEST_SPEND_AUTH = {
  tier: 3 as const,
  amountCents: 2500,
  perTaskCapCents: 10_000,
  dailySpentCents: 0,
  dailyCapCents: 50_000,
  monthlySpentCents: 0,
  monthlyCapCents: 500_000,
  billingArmed: true,
  lockdown: false,
  useSlopCash: false,
  slopCashEnabled: false,
};

async function fetchTwinAds(mockUrl: string): Promise<TwinAdCampaign[]> {
  const res = await fetch(`${mockUrl}/_mock/state/ads`);
  const data = (await res.json()) as { campaigns: TwinAdCampaign[] };
  return data.campaigns;
}

async function fetchTwinTraffic(mockUrl: string, service?: string): Promise<TrafficEntry[]> {
  const qs = service ? `?service=${encodeURIComponent(service)}&limit=100` : "?limit=100";
  const res = await fetch(`${mockUrl}/_mock/traffic${qs}`);
  const data = (await res.json()) as { entries: TrafficEntry[] };
  return data.entries;
}

async function launchOnTwin(
  registry: AdAdapterRegistry,
  platform: AdPlatform,
  accountId: string,
  idx: number,
): Promise<string> {
  const launched = await registry.launchCampaign({
    platform,
    accountId,
    campaignName: `${platform} launch ${idx}`,
    city: "nyc",
    objective: "CONVERSIONS",
    dailyBudgetCents: 2500,
    destinationUrl: "https://ntwrk.party/nyc",
    adCopy: "Meet real people in NYC",
    idempotencyKey: `launch-${platform}-${accountId}-${idx}`,
    spend: TEST_SPEND_AUTH,
  });
  expect(launched.ok, launched.reason).toBe(true);
  expect(launched.externalRef).toBeTruthy();
  return launched.externalRef!;
}

describe("AdAdapterRegistry pause/resume actually calls the platform Digital Twin", () => {
  let mockServer: MockServicesServer;
  let mockEnv: Record<string, string>;

  beforeAll(async () => {
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 88 });
    mockEnv = { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: mockServer.url };
  });

  beforeEach(async () => {
    await fetch(`${mockServer.url}/_mock/reset`, { method: "POST" });
    await fetch(`${mockServer.url}/_mock/chaos`, { method: "DELETE" });
    await fetch(`${mockServer.url}/_mock/script`, { method: "DELETE" });
  });

  afterAll(async () => {
    await mockServer.stop();
  });

  test("meta pause and resume transition campaign status via POST /ads/meta/v22.0/:id", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const extId = await launchOnTwin(registry, "meta_ads", "act_9", 1);

    const paused = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: extId,
      accountId: "act_9",
    });
    expect(paused.ok).toBe(true);
    expect(paused.mode).toBe("mock_http");
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("PAUSED");

    const resumed = await registry.resumeCampaign({
      platform: "meta_ads",
      externalCampaignId: extId,
      accountId: "act_9",
    });
    expect(resumed.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("ACTIVE");

    const traffic = await fetchTwinTraffic(mockServer.url, "meta_ads");
    const statusHits = traffic.filter((e) => e.method === "POST" && e.path === `/ads/meta/v22.0/${extId}`);
    expect(statusHits).toHaveLength(2);
  });

  test("google pause sends PAUSED and resume sends ENABLED via campaigns:mutate", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const resourceName = await launchOnTwin(registry, "google_ads", "123", 1);
    const shortId = resourceName.split("/").pop()!;

    const paused = await registry.pauseCampaign({
      platform: "google_ads",
      externalCampaignId: resourceName,
      accountId: "123",
    });
    expect(paused.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === shortId)?.status).toBe("PAUSED");

    const resumed = await registry.resumeCampaign({
      platform: "google_ads",
      externalCampaignId: resourceName,
      accountId: "123",
    });
    expect(resumed.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === shortId)?.status).toBe("ACTIVE");

    const traffic = await fetchTwinTraffic(mockServer.url, "google_ads");
    const mutateHits = traffic.filter(
      (e) => e.method === "POST" && e.path === "/ads/google/v23/customers/123/campaigns:mutate",
    );
    expect(mutateHits).toHaveLength(3);
  });

  test("tiktok pause and resume call /campaign/status/update/ with DISABLE and ENABLE", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const extId = await launchOnTwin(registry, "tiktok_ads", "adv_7", 1);
    // Create must carry advertiser_id so the twin stores the campaign under
    // the same advertiser the status update later scopes to.
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.accountId).toBe("adv_7");

    const paused = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: extId,
      accountId: "adv_7",
    });
    expect(paused.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("PAUSED");

    const resumed = await registry.resumeCampaign({
      platform: "tiktok_ads",
      externalCampaignId: extId,
      accountId: "adv_7",
    });
    expect(resumed.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("ACTIVE");

    const traffic = await fetchTwinTraffic(mockServer.url, "tiktok_ads");
    expect(
      traffic.filter((e) => e.method === "POST" && e.path === "/ads/tiktok/open_api/v1.3/campaign/status/update/"),
    ).toHaveLength(2);
  });

  test("tiktok pause sends the resolved advertiser_id for blank or padded accountId", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const defaultId = await launchOnTwin(registry, "tiktok_ads", "", 11);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === defaultId)?.accountId).toBe(
      "act_default",
    );
    const pausedDefault = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: defaultId,
      accountId: "",
    });
    expect(pausedDefault.ok, pausedDefault.reason).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === defaultId)?.status).toBe(
      "PAUSED",
    );

    const foreignId = await launchOnTwin(registry, "tiktok_ads", "adv_9", 13);
    const pausedBlankForeign = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: foreignId,
      accountId: "",
    });
    expect(pausedBlankForeign.ok).toBe(false);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === foreignId)?.status).toBe(
      "ACTIVE",
    );

    const paddedId = await launchOnTwin(registry, "tiktok_ads", " adv_7 ", 12);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === paddedId)?.accountId).toBe(
      "adv_7",
    );
    const pausedPadded = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: paddedId,
      accountId: " adv_7 ",
    });
    expect(pausedPadded.ok, pausedPadded.reason).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === paddedId)?.status).toBe(
      "PAUSED",
    );
  });

  test("tiktok HTTP 200 with a non-zero code is a failure, not a pause", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const extId = await launchOnTwin(registry, "tiktok_ads", "adv_7", 2);
    await fetch(`${mockServer.url}/_mock/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "tiktok_ads",
        pathPrefix: "/ads/tiktok/open_api/v1.3/campaign/status/update",
        status: 200,
        body: { code: 40002, message: "No permission to operate campaign", data: {} },
        once: true,
      }),
    });

    const res = await registry.pauseCampaign({
      platform: "tiktok_ads",
      externalCampaignId: extId,
      accountId: "adv_7",
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("40002");
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("ACTIVE");
  });

  test("reddit pause and resume PATCH configured_status on the twin", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const extId = await launchOnTwin(registry, "reddit_ads", "acct_3", 1);

    const paused = await registry.pauseCampaign({
      platform: "reddit_ads",
      externalCampaignId: extId,
      accountId: "acct_3",
    });
    expect(paused.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("PAUSED");

    const resumed = await registry.resumeCampaign({
      platform: "reddit_ads",
      externalCampaignId: extId,
      accountId: "acct_3",
    });
    expect(resumed.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("ACTIVE");

    const traffic = await fetchTwinTraffic(mockServer.url, "reddit_ads");
    expect(
      traffic.filter((e) => e.method === "PATCH" && e.path === `/ads/reddit/api/v3/ad_accounts/acct_3/campaigns/${extId}`),
    ).toHaveLength(2);
  });

  test("x pause and resume PUT entity_status on the twin", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const extId = await launchOnTwin(registry, "x_ads", "acct_5", 1);

    const paused = await registry.pauseCampaign({
      platform: "x_ads",
      externalCampaignId: extId,
      accountId: "acct_5",
    });
    expect(paused.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("PAUSED");

    const resumed = await registry.resumeCampaign({
      platform: "x_ads",
      externalCampaignId: extId,
      accountId: "acct_5",
    });
    expect(resumed.ok).toBe(true);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("ACTIVE");

    const traffic = await fetchTwinTraffic(mockServer.url, "x_ads");
    expect(
      traffic.filter((e) => e.method === "PUT" && e.path === `/ads/x/12/accounts/acct_5/campaigns/${extId}`),
    ).toHaveLength(2);
  });

  test("a platform 500 chaos fault is reported as a failure, not a success", async () => {
    const registry = new AdAdapterRegistry({
      env: mockEnv,
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const extId = await launchOnTwin(registry, "meta_ads", "act_9", 2);
    await fetch(`${mockServer.url}/_mock/chaos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "meta-pause-500",
        service: "meta_ads",
        pathPattern: `/ads/meta/v22.0/${extId}`,
        probability: 1,
        fault: { kind: "http_error", status: 500, body: { error: "boom" } },
      }),
    });

    const res = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: extId,
      accountId: "act_9",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(500);
    expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === extId)?.status).toBe("ACTIVE");
  });

  test("dry-run mode makes no HTTP call and reports dry_run", async () => {
    const before = (await fetchTwinTraffic(mockServer.url)).length;
    const registry = new AdAdapterRegistry({
      env: { NODE_ENV: "test" },
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const res = await registry.pauseCampaign({
      platform: "meta_ads",
      externalCampaignId: "meta_c_1",
      accountId: "act_9",
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("dry_run");
    expect((await fetchTwinTraffic(mockServer.url)).length).toBe(before);
  });

  test("live credentials resolve real Graph API host without MARKETING_MOCK_BASE_URL", () => {
    const registry = new AdAdapterRegistry({
      env: { NODE_ENV: "test", META_ADS_ACCESS_TOKEN: "tok-live", MARKETING_LIVE_BILLING: "1" },
      clock: new SimClock(Date.parse("2026-12-03T18:00:00Z")),
    });
    const statuses = registry.getStatus();
    const meta = statuses.find((s) => s.platform === "meta_ads");
    expect(meta?.configured).toBe(true);
    expect(meta?.mockMode).toBe(false);
    expect(meta?.campaignUrl).toContain("https://graph.facebook.com/v22.0/");
  });

  test("every platform transitions ACTIVE -> PAUSED via its real twin endpoint", async () => {
    const platforms: AdPlatform[] = ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"];
    const clock = new SimClock(Date.parse("2026-12-03T18:00:00Z"));
    const registry = new AdAdapterRegistry({ env: mockEnv, clock });
    for (const [i, platform] of platforms.entries()) {
      const extId = await launchOnTwin(registry, platform, "acct_1", i + 10);
      clock.advance(5_000);
      const res = await registry.pauseCampaign({
        platform,
        externalCampaignId: extId,
        accountId: "acct_1",
      });
      expect(res.ok, res.reason).toBe(true);
      const shortId = extId.split("/").pop()!;
      expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === shortId)?.status).toBe("PAUSED");
      clock.advance(5_000);
    }
  });
});

describe("pause/resume route keeps the stored status on platform failure (Digital Twin)", () => {
  const ROUTE_TOKEN = "ad-route-test-bearer-token";
  let mockServer: MockServicesServer;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;

  beforeAll(async () => {
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 89 });
  });

  beforeEach(async () => {
    await fetch(`${mockServer.url}/_mock/reset`, { method: "POST" });
    await fetch(`${mockServer.url}/_mock/chaos`, { method: "DELETE" });
    await fetch(`${mockServer.url}/_mock/script`, { method: "DELETE" });
  });

  afterAll(async () => {
    await mockServer.stop();
  });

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
    const env = { NODE_ENV: "test", MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockServer.url };
    const adAdapters = new AdAdapterRegistry({ env, clock });
    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: ROUTE_TOKEN,
      adAdapters,
      env,
    });
    return seeded.id;
  }

  async function launchReddit(campaignId: string): Promise<{ id: string; externalId: string }> {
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
    const created = (await createRes.json()) as {
      ok: boolean;
      campaign: { id: string; status: string; externalRef: string | null };
    };
    expect(created.ok).toBe(true);
    expect(created.campaign.status).toBe("active");
    expect(created.campaign.externalRef).toBeTruthy();
    return { id: created.campaign.id, externalId: created.campaign.externalRef! };
  }

  test("a platform 500 on pause leaves the stored campaign active", async () => {
    const campaignId = await startRouteServer();
    try {
      const { id: adId, externalId } = await launchReddit(campaignId);
      await fetch(`${mockServer.url}/_mock/chaos`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "reddit-pause-500",
          service: "reddit_ads",
          pathPattern: `/ads/reddit/api/v3/ad_accounts/acct_42/campaigns/${externalId}`,
          probability: 1,
          fault: { kind: "http_error", status: 500, body: { code: 500, message: "boom" } },
        }),
      });

      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/pause`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(500);
      const paused = (await pauseRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(paused.ok).toBe(false);
      expect(paused.campaign.status).toBe("active");

      const listRes = await fetch(`${server.url}/api/ads/campaigns`, {
        headers: { authorization: `Bearer ${ROUTE_TOKEN}` },
      });
      const listed = (await listRes.json()) as { campaigns: Array<{ id: string; status: string }> };
      expect(listed.campaigns.find((c) => c.id === adId)?.status).toBe("active");

      const traffic = await fetchTwinTraffic(mockServer.url, "reddit_ads");
      expect(
        traffic.some(
          (e) =>
            e.method === "PATCH" &&
            e.path === `/ads/reddit/api/v3/ad_accounts/acct_42/campaigns/${externalId}` &&
            e.status === 500,
        ),
      ).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("a successful pause reaches the account the launch used", async () => {
    const campaignId = await startRouteServer();
    try {
      const { id: adId, externalId } = await launchReddit(campaignId);
      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/pause`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(200);
      const paused = (await pauseRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(paused.ok).toBe(true);
      expect(paused.campaign.status).toBe("paused");
      expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === externalId)?.status).toBe("PAUSED");

      const traffic = await fetchTwinTraffic(mockServer.url, "reddit_ads");
      expect(
        traffic.some(
          (e) =>
            e.method === "PATCH" &&
            e.path === `/ads/reddit/api/v3/ad_accounts/acct_42/campaigns/${externalId}` &&
            e.status === 200,
        ),
      ).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("a successful resume reaches the account the launch used", async () => {
    const campaignId = await startRouteServer();
    try {
      const { id: adId, externalId } = await launchReddit(campaignId);
      const pauseRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/pause`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pauseRes.status).toBe(200);
      expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === externalId)?.status).toBe("PAUSED");

      const resumeRes = await fetch(`${server.url}/api/ads/campaigns/${adId}/resume`, {
        method: "POST",
        headers: { authorization: `Bearer ${ROUTE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(resumeRes.status).toBe(200);
      const resumed = (await resumeRes.json()) as { ok: boolean; campaign: { status: string } };
      expect(resumed.ok).toBe(true);
      expect(resumed.campaign.status).toBe("active");
      expect((await fetchTwinAds(mockServer.url)).find((c) => c.id === externalId)?.status).toBe("ACTIVE");

      const traffic = await fetchTwinTraffic(mockServer.url, "reddit_ads");
      expect(
        traffic.filter(
          (e) =>
            e.method === "PATCH" &&
            e.path === `/ads/reddit/api/v3/ad_accounts/acct_42/campaigns/${externalId}` &&
            e.status === 200,
        ),
      ).toHaveLength(2);
    } finally {
      await server.stop();
    }
  });
});
