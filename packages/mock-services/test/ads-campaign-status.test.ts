import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ads campaign status validation", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const post = async (path: string, body: Record<string, unknown>, method = "POST") => {
    const res = await fetch(`${mock.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  it("rejects an unknown status on create instead of silently activating the campaign", async () => {
    const meta = await post("/ads/meta/v21.0/act_7/campaigns", { name: "Archived", status: "ARCHIVED" });
    expect(meta.status).toBe(400);

    const google = await post("/ads/google/v18/customers/7/campaigns:mutate", {
      operations: [{ create: { name: "Removed", status: "REMOVED" } }],
    });
    expect(google.status).toBe(400);

    const reddit = await post("/ads/reddit/api/v3/ad_accounts/rd_7/campaigns", {
      data: { name: "Deleted", configured_status: "DELETED" },
    });
    expect(reddit.status).toBe(400);

    const x = await post("/ads/x/12/accounts/x_7/campaigns", { name: "Draft", entity_status: "DRAFT" });
    expect(x.status).toBe(400);

    // Controls: a known paused status and an omitted status still create.
    const paused = await post("/ads/meta/v21.0/act_7/campaigns", { name: "Paused", status: "PAUSED" });
    expect(paused.status).toBe(200);
    const omitted = await post("/ads/x/12/accounts/x_7/campaigns", { name: "Default" });
    expect(omitted.status).toBe(201);
    expect(omitted.json.data.entity_status).toBe("ACTIVE");
  });

  it("rejects an unknown status on update instead of reporting success without applying it", async () => {
    const created = await post("/ads/meta/v21.0/act_8/campaigns", { name: "Live", status: "PAUSED" });
    expect(created.status).toBe(200);
    const id = created.json.id as string;

    const bad = await post(`/ads/meta/v21.0/${id}`, { status: "DELETED", daily_budget: 99_000 });
    expect(bad.status).toBe(400);

    const rows = (await (await fetch(`${mock.url}/ads/meta/v21.0/act_8/insights`)).json()) as {
      data: Array<{ campaign_id: string; status: string; daily_budget: string }>;
    };
    const row = rows.data.find((r) => r.campaign_id === id);
    expect(row?.status).toBe("PAUSED");
    expect(row?.daily_budget).not.toBe("99000");

    const good = await post(`/ads/meta/v21.0/${id}`, { status: "ACTIVE" });
    expect(good.status).toBe(200);
    expect(good.json.status).toBe("ACTIVE");
  });
});
