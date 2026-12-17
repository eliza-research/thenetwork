import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type InsightsPayload = {
  data: Array<{ campaign_id: string }>;
  paging?: { cursors?: { before?: string; after?: string }; next?: string };
};

const SESSION = "meta-insights-paging";

async function createCampaign(server: MockServicesServer, name: string): Promise<string> {
  const res = await fetch(`${server.url}/ads/meta/v21.0/act_1413/campaigns`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mock-session": SESSION },
    body: JSON.stringify({ name, daily_budget: 10000, city: "nyc" }),
  });
  expect(res.status).toBe(200);
  const payload = (await res.json()) as { id: string };
  return payload.id;
}

async function insights(server: MockServicesServer, query: string): Promise<{ status: number; payload: InsightsPayload }> {
  const res = await fetch(`${server.url}/ads/meta/v21.0/act_1413/insights${query}`, {
    headers: { "x-mock-session": SESSION },
  });
  return { status: res.status, payload: (await res.json()) as InsightsPayload };
}

describe("meta ads insights twin limit/after paging", () => {
  let server: MockServicesServer;
  let ids: string[] = [];

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 17, 7, 0, 0) });
    ids = [
      await createCampaign(server, "Insights paging one"),
      await createCampaign(server, "Insights paging two"),
      await createCampaign(server, "Insights paging three"),
    ];
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("limit bounds the page and returns paging cursors and next", async () => {
    const { status, payload } = await insights(server, "?limit=2");
    expect(status).toBe(200);
    expect(payload.data.map((row) => row.campaign_id)).toEqual(ids.slice(0, 2));
    expect(payload.paging?.cursors?.before).toBe(ids[0]);
    expect(payload.paging?.cursors?.after).toBe(ids[1]);
    expect(payload.paging?.next).toContain(`after=${ids[1]}`);
  });

  test("after cursor returns the remaining rows with no next", async () => {
    const { status, payload } = await insights(server, `?limit=2&after=${ids[1]}`);
    expect(status).toBe(200);
    expect(payload.data.map((row) => row.campaign_id)).toEqual(ids.slice(2));
    expect(payload.paging?.next).toBeUndefined();
  });

  test("unknown after cursor is a 400", async () => {
    const { status } = await insights(server, "?limit=2&after=meta_c_nope");
    expect(status).toBe(400);
  });
});
