import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { AdAdapterRegistry, type AdPlatform } from "../src/adapters/ads.ts";

interface SeenCall {
  url: string;
  method: string;
  body: unknown;
}

function stubFetch(calls: SeenCall[], status = 200, payload: unknown = { ok: true }) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
    });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as never;
}

const MOCK_ENV = { MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311" };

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

  test("tiktok pause calls the status-update endpoint with CAMPAIGN_STATUS_DISABLE", async () => {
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
      opt_status: "CAMPAIGN_STATUS_DISABLE",
    });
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
      env: {},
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
      env: { META_ADS_ACCESS_TOKEN: "tok-live", MARKETING_LIVE_BILLING: "1" },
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
