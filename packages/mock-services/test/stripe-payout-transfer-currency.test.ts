import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function balanceCents(mock: MockServicesServer): Promise<number> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/balance`);
  const json = (await res.json()) as { available: Array<{ amount: number; currency: string }> };
  expect(json.available[0]!.currency).toBe("usd");
  return json.available[0]!.amount;
}

async function postPayout(
  mock: MockServicesServer,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/payouts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function postTransfer(
  mock: MockServicesServer,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function listPayouts(mock: MockServicesServer): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/payouts`);
  const json = (await res.json()) as { data: Array<Record<string, unknown>> };
  return json.data;
}

async function listTransfers(mock: MockServicesServer): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/transfers`);
  const json = (await res.json()) as { data: Array<Record<string, unknown>> };
  return json.data;
}

async function registerSink(mock: MockServicesServer): Promise<void> {
  const res = await fetch(`${mock.url}/_mock/webhooks/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      service: "stripe",
      url: `${mock.url}/webhooks-sink/stripe-check`,
      secret: "whsec_stripe_check",
    }),
  });
  expect(res.status).toBe(201);
}

async function stripeEventCount(mock: MockServicesServer, eventType: string): Promise<number> {
  const history = (await (await fetch(`${mock.url}/_mock/webhooks`)).json()) as {
    history: Array<{ service: string; eventType: string }>;
  };
  return history.history.filter((h) => h.service === "stripe" && h.eventType === eventType).length;
}

describe("stripe payout and transfer currency", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
    await registerSink(mock);
  });

  test("a payout in another currency is rejected and the balance is untouched", async () => {
    const before = await balanceCents(mock);
    const res = await postPayout(mock, { amount: 1000, currency: "eur" });
    expect(res.status).toBe(400);
    expect((res.json.error as { type: string }).type).toBe("invalid_request_error");
    expect((res.json.error as { code: string }).code).toBe("from_balance_unsupported_currency");
    expect((res.json.error as { message: string }).message).toContain("eur");
    expect(await balanceCents(mock)).toBe(before);
    expect(await listPayouts(mock)).toHaveLength(0);
    expect(await stripeEventCount(mock, "payout.paid")).toBe(0);
  });

  test("a payout in the balance currency succeeds and debits the balance", async () => {
    const before = await balanceCents(mock);
    const res = await postPayout(mock, { amount: 1000, currency: "usd" });
    expect(res.status).toBe(200);
    expect(res.json.currency).toBe("usd");
    expect(await balanceCents(mock)).toBe(before - 1000);
    expect(await listPayouts(mock)).toHaveLength(1);
    expect(await stripeEventCount(mock, "payout.paid")).toBe(1);
  });

  test("payout currency matching is case-insensitive and defaults to usd", async () => {
    const upper = await postPayout(mock, { amount: 1000, currency: "USD" });
    expect(upper.status).toBe(200);
    expect(upper.json.currency).toBe("usd");
    const missing = await postPayout(mock, { amount: 1000 });
    expect(missing.status).toBe(200);
    expect(missing.json.currency).toBe("usd");
  });

  test("a transfer in another currency is rejected and the balance is untouched", async () => {
    const before = await balanceCents(mock);
    const res = await postTransfer(mock, { amount: 1000, currency: "eur", destination: "acct_worker_1" });
    expect(res.status).toBe(400);
    expect((res.json.error as { type: string }).type).toBe("invalid_request_error");
    expect((res.json.error as { code: string }).code).toBe("from_balance_unsupported_currency");
    expect((res.json.error as { message: string }).message).toContain("eur");
    expect(await balanceCents(mock)).toBe(before);
    expect(await listTransfers(mock)).toHaveLength(0);
    expect(await stripeEventCount(mock, "transfer.created")).toBe(0);
  });

  test("a transfer in the balance currency succeeds and debits the balance", async () => {
    const before = await balanceCents(mock);
    const res = await postTransfer(mock, { amount: 1000, currency: "usd", destination: "acct_worker_1" });
    expect(res.status).toBe(200);
    expect(res.json.currency).toBe("usd");
    expect(await balanceCents(mock)).toBe(before - 1000);
    expect(await listTransfers(mock)).toHaveLength(1);
  });
});
