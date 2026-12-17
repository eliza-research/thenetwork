import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices } from "../src/index.js";

interface PageInfo {
  page: number;
  page_size: number;
  total_number: number;
  total_page: number;
}

interface ReportResponse {
  code: number;
  data: {
    list: Array<{ dimensions: { campaign_id: string } }>;
    page_info: PageInfo;
  };
}

describe("TikTok integrated report pagination", () => {
  let mock: Awaited<ReturnType<typeof startMockServices>>;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, clock: new SimClock() });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.baseUrl}/__sim/reset`, { method: "POST" });
  });

  async function createCampaign(name: string): Promise<string> {
    const res = await fetch(`${mock.baseUrl}/ads/tiktok/open_api/v1.3/campaign/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ advertiser_id: "adv-1", campaign_name: name, budget: 100 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { campaign_id: string } };
    return body.data.campaign_id;
  }

  function ids(report: ReportResponse): string[] {
    return report.data.list.map((row) => row.dimensions.campaign_id);
  }

  async function getReport(query: string): Promise<ReportResponse> {
    const res = await fetch(
      `${mock.baseUrl}/ads/tiktok/open_api/v1.3/report/integrated/get?advertiser_id=adv-1&${query}`,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as ReportResponse;
  }

  it("honors page and page_size query parameters", async () => {
    const created = [await createCampaign("one"), await createCampaign("two"), await createCampaign("three")];

    const first = await getReport("page=1&page_size=2");
    expect(ids(first)).toEqual(created.slice(0, 2));
    expect(first.data.page_info).toEqual({ page: 1, page_size: 2, total_number: 3, total_page: 2 });

    const second = await getReport("page=2&page_size=2");
    expect(ids(second)).toEqual(created.slice(2));
    expect(second.data.page_info).toEqual({ page: 2, page_size: 2, total_number: 3, total_page: 2 });
  });

  it("honors page and page_size from the POST body", async () => {
    const created = [await createCampaign("one"), await createCampaign("two"), await createCampaign("three")];

    const res = await fetch(`${mock.baseUrl}/ads/tiktok/open_api/v1.3/report/integrated/get`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ advertiser_id: "adv-1", page: 2, page_size: 2 }),
    });
    expect(res.status).toBe(200);
    const report = (await res.json()) as ReportResponse;
    expect(ids(report)).toEqual(created.slice(2));
    expect(report.data.page_info).toEqual({ page: 2, page_size: 2, total_number: 3, total_page: 2 });
  });

  it("defaults to page 1 with page_size 10 and clamps page_size to 1000", async () => {
    const created = [await createCampaign("one"), await createCampaign("two"), await createCampaign("three")];

    const defaults = await getReport("");
    expect(ids(defaults)).toEqual(created);
    expect(defaults.data.page_info).toEqual({ page: 1, page_size: 10, total_number: 3, total_page: 1 });

    const clamped = await getReport("page_size=5000");
    expect(ids(clamped)).toEqual(created);
    expect(clamped.data.page_info).toEqual({ page: 1, page_size: 1000, total_number: 3, total_page: 1 });
  });
});
