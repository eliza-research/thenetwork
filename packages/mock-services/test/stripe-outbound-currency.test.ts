import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function postOutboundPayment(
  mock: MockServicesServer,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/outbound_payments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function listOutboundPayments(mock: MockServicesServer): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/outbound_payments`);
  const json = (await res.json()) as { data: Array<Record<string, unknown>> };
  return json.data;
}

async function createFinancialAccount(
  mock: MockServicesServer,
  currency: string,
): Promise<string> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/financial_accounts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ currency }),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string };
  return json.id;
}

async function topUpFinancialAccount(
  mock: MockServicesServer,
  faId: string,
  amount: number,
): Promise<void> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/inbound_transfers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ financial_account: faId, amount }),
  });
  expect(res.status).toBe(200);
}

async function financialAccountBalance(mock: MockServicesServer, faId: string): Promise<number> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/financial_accounts`);
  const json = (await res.json()) as {
    data: Array<{ id: string; balance: { cash: Record<string, number> } }>;
  };
  const fa = json.data.find((entry) => entry.id === faId);
  expect(fa).toBeDefined();
  return Object.values(fa!.balance.cash)[0]!;
}

describe("stripe treasury outbound payment currency", () => {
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

  test("a payment in another currency is rejected and the balance is untouched", async () => {
    const before = await financialAccountBalance(mock, "fa_default_ops");
    const res = await postOutboundPayment(mock, {
      financial_account: "fa_default_ops",
      amount: 1000,
      currency: "eur",
    });
    expect(res.status).toBe(400);
    expect((res.json.error as { type: string }).type).toBe("invalid_request_error");
    expect((res.json.error as { message: string }).message).toContain("eur");
    expect(await financialAccountBalance(mock, "fa_default_ops")).toBe(before);
    expect(await listOutboundPayments(mock)).toHaveLength(0);
    const history = (await (await fetch(`${mock.url}/_mock/webhooks`)).json()) as {
      history: Array<{ service: string; eventType: string }>;
    };
    expect(history.history.filter((h) => h.service === "stripe" && h.eventType === "treasury.outbound_payment.posted")).toHaveLength(0);
  });

  test("a non-string currency is rejected and the balance is untouched", async () => {
    const before = await financialAccountBalance(mock, "fa_default_ops");
    const res = await postOutboundPayment(mock, {
      financial_account: "fa_default_ops",
      amount: 1000,
      currency: 123,
    });
    expect(res.status).toBe(400);
    expect((res.json.error as { type: string }).type).toBe("invalid_request_error");
    expect(await financialAccountBalance(mock, "fa_default_ops")).toBe(before);
    expect(await listOutboundPayments(mock)).toHaveLength(0);
  });

  test("a payment in the account currency succeeds and debits the balance", async () => {
    const before = await financialAccountBalance(mock, "fa_default_ops");
    const res = await postOutboundPayment(mock, {
      financial_account: "fa_default_ops",
      amount: 1000,
      currency: "usd",
    });
    expect(res.status).toBe(200);
    expect(res.json.currency).toBe("usd");
    expect(await financialAccountBalance(mock, "fa_default_ops")).toBe(before - 1000);
    expect(await listOutboundPayments(mock)).toHaveLength(1);
  });

  test("currency matching is case-insensitive", async () => {
    const res = await postOutboundPayment(mock, {
      financial_account: "fa_default_ops",
      amount: 1000,
      currency: "USD",
    });
    expect(res.status).toBe(200);
    expect(res.json.currency).toBe("usd");
  });

  test("a euro account pays euros and rejects dollars", async () => {
    const faId = await createFinancialAccount(mock, "eur");
    await topUpFinancialAccount(mock, faId, 5000);
    const eur = await postOutboundPayment(mock, {
      financial_account: faId,
      amount: 1000,
      currency: "eur",
    });
    expect(eur.status).toBe(200);
    expect(eur.json.currency).toBe("eur");
    const usd = await postOutboundPayment(mock, {
      financial_account: faId,
      amount: 1000,
      currency: "usd",
    });
    expect(usd.status).toBe(400);
    expect(await listOutboundPayments(mock)).toHaveLength(1);
  });

  test("a missing currency still defaults to usd", async () => {
    const res = await postOutboundPayment(mock, {
      financial_account: "fa_default_ops",
      amount: 1000,
    });
    expect(res.status).toBe(200);
    expect(res.json.currency).toBe("usd");
  });
});
