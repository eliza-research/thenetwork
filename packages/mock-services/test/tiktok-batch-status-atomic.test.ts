import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function jsonPost(url: string, body: Record<string, unknown> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("tiktok campaign status batch update atomicity", () => {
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

  async function campaignStatus(id: string): Promise<string | undefined> {
    const res = await fetch(`${mock.url}/_mock/state/ads`);
    const data = (await res.json()) as { campaigns: Array<{ id: string; status: string }> };
    return data.campaigns.find((c) => c.id === id)?.status;
  }

  it("does not mutate earlier campaigns when a later batch id is missing", async () => {
    const created = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/create`, {
      advertiser_id: "adv_1",
      campaign_name: "Atomic batch",
    });
    expect(created.status).toBe(200);
    const id = created.json.data.campaign_id as string;
    expect(await campaignStatus(id)).toBe("ACTIVE");

    const batch = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/status/update`, {
      campaign_ids: [id, "ttads_missing"],
      operation_status: "DISABLE",
    });
    expect(batch.status).toBe(404);
    expect(await campaignStatus(id)).toBe("ACTIVE");

    const valid = await jsonPost(`${mock.url}/ads/tiktok/open_api/v1.3/campaign/status/update`, {
      campaign_ids: [id],
      operation_status: "DISABLE",
    });
    expect(valid.status).toBe(200);
    expect(await campaignStatus(id)).toBe("PAUSED");
  });
});
