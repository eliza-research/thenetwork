import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("google ads mutate customer scoping", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function mutate(customerId: string, body: Record<string, unknown>) {
    const res = await fetch(`${mock.url}/ads/google/v18/customers/${customerId}/campaigns:mutate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function campaignStatus(customerId: string, campaignId: string) {
    const res = await fetch(`${mock.url}/ads/google/v18/customers/${customerId}/googleAds:search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "SELECT campaign.id, campaign.status FROM campaign" }),
    });
    const json = (await res.json()) as {
      results: Array<{ campaign: { id: string; status: string } }>;
    };
    return json.results.find((r) => r.campaign.id === campaignId)?.campaign.status;
  }

  it("refuses a campaign status update addressed to another customer", async () => {
    const created = await mutate("111", {
      operations: [{ create: { name: "Owner campaign", budgetMicros: 50_000_000 } }],
    });
    expect(created.status).toBe(200);
    const resourceName = (created.json.results as Array<{ resourceName: string }>)[0]!.resourceName;
    const campaignId = resourceName.split("/").pop()!;
    expect(resourceName).toBe(`customers/111/campaigns/${campaignId}`);
    expect(await campaignStatus("111", campaignId)).toBe("ENABLED");

    const crossCustomer = await mutate("222", {
      operations: [{ update: { resourceName, status: "PAUSED" }, updateMask: "status" }],
    });
    expect(crossCustomer.status).toBe(404);
    expect(await campaignStatus("111", campaignId)).toBe("ENABLED");

    const mismatchedResource = await mutate("111", {
      operations: [
        {
          update: { resourceName: `customers/222/campaigns/${campaignId}`, status: "PAUSED" },
          updateMask: "status",
        },
      ],
    });
    expect(mismatchedResource.status).toBe(404);
    expect(await campaignStatus("111", campaignId)).toBe("ENABLED");

    const paused = await mutate("111", {
      operations: [{ update: { resourceName, status: "PAUSED" }, updateMask: "status" }],
    });
    expect(paused.status).toBe(200);
    expect(await campaignStatus("111", campaignId)).toBe("PAUSED");

    const resumed = await mutate("111", {
      operations: [{ update: { resourceName, status: "ENABLED" }, updateMask: "status" }],
    });
    expect(resumed.status).toBe(200);
    expect(await campaignStatus("111", campaignId)).toBe("ENABLED");
  });
});
