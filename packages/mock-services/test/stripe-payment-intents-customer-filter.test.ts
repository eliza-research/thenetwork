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
): Promise<{ status: number; json: { object: string; has_more?: boolean; data: Array<{ id: string; customer: string | null }>; error?: { code?: string } } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/stripe/v1/payment_intents${query ? `?${query}` : ""}`);
  return {
    status: res.status,
    json: (await res.json()) as { object: string; has_more?: boolean; data: Array<{ id: string; customer: string | null }>; error?: { code?: string } },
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

  test("pagination honors limit, starting_after and ending_before within the customer filter", async () => {
    const first = await createPaymentIntent(mock, "cus_alpha");
    const other = await createPaymentIntent(mock, "cus_beta");
    const second = await createPaymentIntent(mock, "cus_alpha");
    const third = await createPaymentIntent(mock, "cus_alpha");

    const page1 = await listPaymentIntents(mock, { customer: "cus_alpha", limit: "2" });
    expect(page1.status).toBe(200);
    expect(page1.json.data.map((pi) => pi.id)).toEqual([first.id, second.id]);
    expect(page1.json.has_more).toBe(true);

    const page2 = await listPaymentIntents(mock, {
      customer: "cus_alpha",
      limit: "2",
      starting_after: second.id,
    });
    expect(page2.json.data.map((pi) => pi.id)).toEqual([third.id]);
    expect(page2.json.has_more).toBe(false);

    const before = await listPaymentIntents(mock, {
      customer: "cus_alpha",
      limit: "1",
      ending_before: third.id,
    });
    expect(before.json.data.map((pi) => pi.id)).toEqual([second.id]);
    expect(before.json.has_more).toBe(true);

    const missing = await listPaymentIntents(mock, { customer: "cus_alpha", starting_after: other.id });
    expect(missing.status).toBe(400);
    expect(missing.json.error?.code).toBe("resource_missing");

    const missingBefore = await listPaymentIntents(mock, { customer: "cus_alpha", ending_before: "pi_missing" });
    expect(missingBefore.status).toBe(400);
    expect(missingBefore.json.error?.code).toBe("resource_missing");
  });
});
