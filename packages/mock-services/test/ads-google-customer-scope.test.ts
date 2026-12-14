import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 11, 6, 16, 0, 0) });
  await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
});

afterAll(async () => {
  await mock.stop(true);
});

async function mutate(customer: string, operations: unknown[]): Promise<Response> {
  return fetch(`${mock.url}/ads/google/v18/customers/${customer}/campaigns:mutate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operations }),
  });
}

describe("google ads campaign customer scope", () => {
  test("refuses updates naming another customer in the path or resource name", async () => {
    const created = await mutate("111", [{ create: { name: "Scoped", status: "ENABLED" } }]);
    expect(created.status).toBe(200);
    const body = (await created.json()) as { results: Array<{ resourceName: string }> };
    const resourceName = body.results[0]!.resourceName;
    const campaignId = resourceName.split("/").at(-1)!;

    const wrongPath = await mutate("222", [
      { update: { resourceName, status: "PAUSED" }, updateMask: "status" },
    ]);
    expect(wrongPath.status).toBe(404);

    const wrongResource = await mutate("111", [
      { update: { resourceName: `customers/222/campaigns/${campaignId}`, status: "PAUSED" }, updateMask: "status" },
    ]);
    expect(wrongResource.status).toBe(404);

    const own = await mutate("111", [
      { update: { resourceName, status: "PAUSED" }, updateMask: "status" },
    ]);
    expect(own.status).toBe(200);
  });
});
