import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

const SESSION_HEADERS = { "x-mock-session": "tremendous-orders-list-params" };

type Order = { id: string; external_id?: string; campaign_id?: string };

async function createOrder(mock: MockServicesServer, externalId: string, campaignId: string): Promise<void> {
  const res = await fetch(`${mock.url}/ops/tremendous/api/v2/orders`, {
    method: "POST",
    headers: { ...SESSION_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({
      external_id: externalId,
      reward: {
        campaign_id: campaignId,
        value: { denomination: 25, currency_code: "USD" },
        delivery: { method: "EMAIL" },
        recipient: { name: "Test Recipient", email: "recipient@example.com" },
      },
    }),
  });
  expect(res.status).toBe(200);
}

async function listOrders(
  mock: MockServicesServer,
  params: Record<string, string> = {},
): Promise<{ status: number; json: { orders: Order[] } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/tremendous/api/v2/orders${query ? `?${query}` : ""}`, {
    headers: SESSION_HEADERS,
  });
  return { status: res.status, json: (await res.json()) as { orders: Order[] } };
}

async function createThreeOrders(mock: MockServicesServer): Promise<void> {
  await createOrder(mock, "ord-first", "camp-a");
  await createOrder(mock, "ord-second", "camp-a");
  await createOrder(mock, "ord-third", "camp-b");
}

describe("tremendous orders list params", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: SESSION_HEADERS });
  });

  test("lists newest first and honors limit and offset", async () => {
    await createThreeOrders(mock);

    const all = await listOrders(mock);
    expect(all.status).toBe(200);
    expect(all.json.orders.map((order) => order.external_id)).toEqual(["ord-third", "ord-second", "ord-first"]);

    const firstPage = await listOrders(mock, { limit: "2" });
    expect(firstPage.json.orders.map((order) => order.external_id)).toEqual(["ord-third", "ord-second"]);

    const secondPage = await listOrders(mock, { limit: "2", offset: "2" });
    expect(secondPage.json.orders.map((order) => order.external_id)).toEqual(["ord-first"]);
  });

  test("campaign_id filter returns only that campaign's orders", async () => {
    await createThreeOrders(mock);

    const campA = await listOrders(mock, { campaign_id: "camp-a" });
    expect(campA.status).toBe(200);
    expect(campA.json.orders.map((order) => order.external_id)).toEqual(["ord-second", "ord-first"]);
    expect(campA.json.orders.every((order) => order.campaign_id === "camp-a")).toBe(true);

    const campB = await listOrders(mock, { campaign_id: "camp-b" });
    expect(campB.json.orders.map((order) => order.external_id)).toEqual(["ord-third"]);
  });

  test("created_at range filters bound the list", async () => {
    await createThreeOrders(mock);

    const future = await listOrders(mock, { "created_at[gte]": "2999-01-01T00:00:00.000Z" });
    expect(future.status).toBe(200);
    expect(future.json.orders).toEqual([]);

    const upToFuture = await listOrders(mock, { "created_at[lte]": "2999-01-01T00:00:00.000Z" });
    expect(upToFuture.json.orders).toHaveLength(3);

    const sincePast = await listOrders(mock, { "created_at[gte]": "2000-01-01T00:00:00.000Z" });
    expect(sincePast.json.orders).toHaveLength(3);
  });
});
