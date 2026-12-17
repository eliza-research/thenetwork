import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function createCustomer(mock: MockServicesServer, email: string): Promise<string> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/customers`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, name: "Customer" }).toString(),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string };
  return json.id;
}

async function listCustomers(
  mock: MockServicesServer,
  params: Record<string, string> = {},
): Promise<{ status: number; json: { object: string; data: Array<{ id: string; email: string }>; has_more: boolean } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/stripe/v1/customers${query ? `?${query}` : ""}`);
  return {
    status: res.status,
    json: (await res.json()) as { object: string; data: Array<{ id: string; email: string }>; has_more: boolean },
  };
}

describe("stripe customers list email filter", () => {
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

  test("email returns only customers with that exact email", async () => {
    const alpha1 = await createCustomer(mock, "alpha@example.com");
    await createCustomer(mock, "beta@example.com");
    const alpha2 = await createCustomer(mock, "alpha@example.com");
    const filtered = await listCustomers(mock, { email: "alpha@example.com" });
    expect(filtered.status).toBe(200);
    expect(filtered.json.data.map((c) => c.id)).toEqual([alpha1, alpha2]);
    const missing = await listCustomers(mock, { email: "nobody@example.com" });
    expect(missing.status).toBe(200);
    expect(missing.json.data).toEqual([]);
  });

  test("email filter is case-sensitive and omitting it returns everyone", async () => {
    await createCustomer(mock, "alpha@example.com");
    await createCustomer(mock, "beta@example.com");
    const upper = await listCustomers(mock, { email: "ALPHA@example.com" });
    expect(upper.status).toBe(200);
    expect(upper.json.data).toEqual([]);
    const all = await listCustomers(mock);
    expect(all.status).toBe(200);
    expect(all.json.data.map((c) => c.email)).toEqual(["alpha@example.com", "beta@example.com"]);
  });
});
