import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function createRefund(mock: MockServicesServer, paymentIntent: string, amount: number): Promise<string> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/refunds`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ payment_intent: paymentIntent, amount: String(amount) }).toString(),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string };
  return json.id;
}

async function listRefunds(
  mock: MockServicesServer,
  params: Record<string, string> = {},
): Promise<{ status: number; json: { object: string; data: Array<{ id: string; payment_intent: string }>; has_more: boolean } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/stripe/v1/refunds${query ? `?${query}` : ""}`);
  return {
    status: res.status,
    json: (await res.json()) as { object: string; data: Array<{ id: string; payment_intent: string }>; has_more: boolean },
  };
}

describe("stripe refunds list payment_intent filter", () => {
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

  test("payment_intent returns only refunds for that PaymentIntent", async () => {
    const first = await createRefund(mock, "pi_refund_a", 100);
    await createRefund(mock, "pi_refund_b", 200);
    const third = await createRefund(mock, "pi_refund_a", 300);
    const filtered = await listRefunds(mock, { payment_intent: "pi_refund_a" });
    expect(filtered.status).toBe(200);
    expect(filtered.json.data.map((r) => r.id)).toEqual([first, third]);
    expect(filtered.json.data.every((r) => r.payment_intent === "pi_refund_a")).toBe(true);
    const missing = await listRefunds(mock, { payment_intent: "pi_missing" });
    expect(missing.status).toBe(200);
    expect(missing.json.data).toEqual([]);
    const all = await listRefunds(mock);
    expect(all.json.data).toHaveLength(3);
  });
});
