import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function createCustomer(mock: MockServicesServer, email: string): Promise<string> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/customers`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email }).toString(),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string };
  return json.id;
}

async function listCustomers(
  mock: MockServicesServer,
  params: Record<string, string> = {},
): Promise<{ status: number; json: { object: string; data: Array<{ id: string }>; has_more: boolean } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/stripe/v1/customers${query ? `?${query}` : ""}`);
  return { status: res.status, json: (await res.json()) as { object: string; data: Array<{ id: string }>; has_more: boolean } };
}

describe("stripe customers list starting_after pagination", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
  });

  test("limit caps the page and starting_after returns the remaining customers", async () => {
    const ids = [
      await createCustomer(mock, "a@ntwrk.test"),
      await createCustomer(mock, "b@ntwrk.test"),
      await createCustomer(mock, "c@ntwrk.test"),
    ];
    const first = await listCustomers(mock, { limit: "2" });
    expect(first.status).toBe(200);
    expect(first.json.data.map((c) => c.id)).toEqual([ids[2], ids[1]]);
    expect(first.json.has_more).toBe(true);
    const second = await listCustomers(mock, { limit: "2", starting_after: ids[1]! });
    expect(second.status).toBe(200);
    expect(second.json.data.map((c) => c.id)).toEqual([ids[0]]);
    expect(second.json.has_more).toBe(false);
  });

  test("walking page by page collects every customer exactly once", async () => {
    const ids = [
      await createCustomer(mock, "a@ntwrk.test"),
      await createCustomer(mock, "b@ntwrk.test"),
      await createCustomer(mock, "c@ntwrk.test"),
    ];
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 5; step++) {
      const page = await listCustomers(mock, cursor ? { limit: "1", starting_after: cursor } : { limit: "1" });
      expect(page.status).toBe(200);
      expect(page.json.data).toHaveLength(1);
      seen.push(page.json.data[0]!.id);
      cursor = page.json.data[0]!.id;
      if (!page.json.has_more) break;
    }
    expect(seen).toEqual([...ids].reverse());
  });

  test("default limit is 10 like real Stripe", async () => {
    for (let i = 0; i < 12; i++) await createCustomer(mock, `user${i}@ntwrk.test`);
    const page = await listCustomers(mock);
    expect(page.status).toBe(200);
    expect(page.json.data).toHaveLength(10);
    expect(page.json.has_more).toBe(true);
  });

  test("unknown starting_after is rejected", async () => {
    await createCustomer(mock, "a@ntwrk.test");
    const page = await listCustomers(mock, { starting_after: "cus_does_not_exist" });
    expect(page.status).toBe(400);
    expect((page.json as unknown as { error: { code: string } }).error.code).toBe("resource_missing");
  });
});
