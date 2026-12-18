import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

async function jsonPost(url: string, body: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("tiktok advertiser_id scoping", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await jsonPost(`${mock.url}/_mock/reset`, { seed: 42, startMs });
  });

  async function createCampaign(advertiserId: string, name: string): Promise<string> {
    const created = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/create`, {
      advertiser_id: advertiserId,
      campaign_name: name,
    });
    expect(created.status).toBe(200);
    return created.json.data.campaign_id as string;
  }

  async function campaignStatus(id: string): Promise<string | undefined> {
    const res = await fetch(`${mock.url}/_mock/state/ads`);
    const data = (await res.json()) as { campaigns: Array<{ id: string; status: string }> };
    return data.campaigns.find((c) => c.id === id)?.status;
  }

  it("does not let one advertiser pause another advertiser's campaign", async () => {
    const id = await createCampaign("adv_1", "Owned by adv_1");

    const cross = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/status/update`, {
      advertiser_id: "adv_2",
      campaign_ids: [id],
      operation_status: "DISABLE",
    });
    expect(cross.status).toBe(404);
    expect(await campaignStatus(id)).toBe("ACTIVE");

    const own = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/status/update`, {
      advertiser_id: "adv_1",
      campaign_ids: [id],
      operation_status: "DISABLE",
    });
    expect(own.status).toBe(200);
    expect(await campaignStatus(id)).toBe("PAUSED");
  });

  it("scopes the integrated report to the requested advertiser", async () => {
    const first = await createCampaign("adv_1", "Report adv_1");
    const second = await createCampaign("adv_2", "Report adv_2");

    const getRes = await fetch(
      `${mock.url}/ads/tiktok/open_api/v1.3/report/integrated/get?advertiser_id=adv_1`,
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      data: { list: Array<{ dimensions: { campaign_id: string } }> };
    };
    expect(getJson.data.list.map((row) => row.dimensions.campaign_id)).toEqual([first]);

    const post = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/report/integrated/get`, {
      advertiser_id: "adv_2",
    });
    expect(post.status).toBe(200);
    expect(
      (post.json.data.list as Array<{ dimensions: { campaign_id: string } }>).map(
        (row) => row.dimensions.campaign_id,
      ),
    ).toEqual([second]);
  });

  it("rejects a mixed batch atomically: no campaign changes when one id is foreign", async () => {
    const own = await createCampaign("adv_1", "Batch own");
    const foreign = await createCampaign("adv_2", "Batch foreign");

    const res = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/status/update`, {
      advertiser_id: "adv_1",
      campaign_ids: [own, foreign],
      operation_status: "DISABLE",
    });
    expect(res.status).toBe(404);
    expect(await campaignStatus(own)).toBe("ACTIVE");
    expect(await campaignStatus(foreign)).toBe("ACTIVE");
  });

  it("trims advertiser_id in status update and report bodies", async () => {
    const id = await createCampaign("adv_1", "Padded adv");
    const other = await createCampaign("adv_2", "Other adv");

    const paused = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/status/update`, {
      advertiser_id: " adv_1 ",
      campaign_ids: [id],
      operation_status: "DISABLE",
    });
    expect(paused.status).toBe(200);
    expect(await campaignStatus(id)).toBe("PAUSED");

    const report = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/report/integrated/get`, {
      advertiser_id: " adv_1 ",
    });
    expect(report.status).toBe(200);
    expect(
      (report.json.data.list as Array<{ dimensions: { campaign_id: string } }>).map(
        (row) => row.dimensions.campaign_id,
      ),
    ).toEqual([id]);
    expect(other).toBeTruthy();
  });

  it("treats a whitespace-only advertiser_id as unscoped in the report and default on create", async () => {
    const first = await createCampaign("adv_1", "Whitespace report adv_1");
    const created = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/create`, {
      advertiser_id: "   ",
      campaign_name: "Whitespace create",
    });
    expect(created.status).toBe(200);
    const createdId = created.json.data.campaign_id as string;

    const state = await fetch(`${mock.url}/_mock/state/ads`);
    const data = (await state.json()) as { campaigns: Array<{ id: string; accountId: string }> };
    expect(data.campaigns.find((c) => c.id === createdId)?.accountId).toBe("adv_default");

    const report = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/report/integrated/get`, {
      advertiser_id: "   ",
    });
    expect(report.status).toBe(200);
    const ids = (report.json.data.list as Array<{ dimensions: { campaign_id: string } }>).map(
      (row) => row.dimensions.campaign_id,
    );
    expect(ids).toContain(first);
    expect(ids).toContain(createdId);
  });
});
