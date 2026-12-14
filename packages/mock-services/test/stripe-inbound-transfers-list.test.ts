import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

interface InboundTransfer {
  id: string;
  object: string;
  financial_account: string;
  amount: number;
  currency: string;
  status: string;
}

async function createInboundTransfer(mock: MockServicesServer, amount: number): Promise<InboundTransfer> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/inbound_transfers`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ financial_account: "fa_default_ops", amount: String(amount) }).toString(),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as InboundTransfer;
}

async function listInboundTransfers(
  mock: MockServicesServer,
): Promise<{ status: number; json: { object: string; data: InboundTransfer[]; has_more: boolean } }> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/treasury/inbound_transfers`);
  return {
    status: res.status,
    json: (await res.json()) as { object: string; data: InboundTransfer[]; has_more: boolean },
  };
}

describe("stripe treasury inbound transfers list", () => {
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

  test("created inbound transfers are listed instead of returning 404", async () => {
    const empty = await listInboundTransfers(mock);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({ object: "list", data: [], has_more: false });

    const first = await createInboundTransfer(mock, 12_345);
    const second = await createInboundTransfer(mock, 500);

    const listed = await listInboundTransfers(mock);
    expect(listed.status).toBe(200);
    expect(listed.json.object).toBe("list");
    expect(listed.json.has_more).toBe(false);
    expect(listed.json.data.map((t) => t.id)).toEqual([first.id, second.id]);
    expect(listed.json.data[0]).toMatchObject({
      object: "treasury.inbound_transfer",
      financial_account: "fa_default_ops",
      amount: 12_345,
      currency: "usd",
      status: "succeeded",
    });
  });
});
