import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function createPaymentIntent(
  mock: MockServicesServer,
  customer?: string,
): Promise<{ id: string; customer: string | null }> {
  const form: Record<string, string> = { amount: "1000", currency: "usd" };
  if (customer) form.customer = customer;
  const res = await fetch(`${mock.url}/ops/stripe/v1/payment_intents`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string; customer: string | null };
  expect(json.customer).toBe(customer ?? null);
  return json;
}

async function listPaymentIntents(
  mock: MockServicesServer,
  params: Record<string, string> = {},
): Promise<{ status: number; json: { object: string; data: Array<{ id: string; customer: string | null }> } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/stripe/v1/payment_intents${query ? `?${query}` : ""}`);
  return {
    status: res.status,
    json: (await res.json()) as { object: string; data: Array<{ id: string; customer: string | null }> },
  };
}

describe("stripe payment intents list customer filter", () => {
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

  test("customer filter returns only that customer's payment intents, in order", async () => {
    const alphaFirst = await createPaymentIntent(mock, "cus_alpha");
    await createPaymentIntent(mock, "cus_beta");
    const alphaSecond = await createPaymentIntent(mock, "cus_alpha");

    const alpha = await listPaymentIntents(mock, { customer: "cus_alpha" });
    expect(alpha.status).toBe(200);
    expect(alpha.json.data.map((pi) => pi.id)).toEqual([alphaFirst.id, alphaSecond.id]);
    expect(alpha.json.data.every((pi) => pi.customer === "cus_alpha")).toBe(true);
  });

  test("unknown customer returns empty and no filter returns everything", async () => {
    const withCustomer = await createPaymentIntent(mock, "cus_alpha");
    const withoutCustomer = await createPaymentIntent(mock);

    const nobody = await listPaymentIntents(mock, { customer: "cus_nobody" });
    expect(nobody.status).toBe(200);
    expect(nobody.json.data).toEqual([]);

    const all = await listPaymentIntents(mock);
    expect(all.status).toBe(200);
    expect(all.json.data.map((pi) => pi.id)).toEqual([withCustomer.id, withoutCustomer.id]);
  });
});
