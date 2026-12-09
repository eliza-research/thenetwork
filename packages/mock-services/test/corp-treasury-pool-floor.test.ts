import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp treasury ledger pools", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses a ledger entry that drives a pool below zero", async () => {
    const base = `${mock.url}/mock/corp/treasury`;
    const post = (body: Record<string, unknown>) =>
      fetch(`${base}/ledger/entries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const overdraft = await post({
      kind: "ownership_allocation",
      lines: [
        { account: "patron_pool", debitCents: 1000, creditCents: 0 },
        { account: "capital_pool", debitCents: 1000, creditCents: 0 },
        { account: "operating_surplus", debitCents: 0, creditCents: 2000 },
      ],
    });
    expect(overdraft.status).toBe(400);
    const overdraftBody = (await overdraft.json()) as { code: string };
    expect(overdraftBody.code).toBe("INSUFFICIENT_POOL_BALANCE");

    const ledger = (await (await fetch(`${base}/ledger`)).json()) as {
      patronPoolBalanceCents: number;
      capitalPoolBalanceCents: number;
    };
    expect(ledger.patronPoolBalanceCents).toBe(0);
    expect(ledger.capitalPoolBalanceCents).toBe(0);

    const allocation = await post({ amountCents: 100_000 });
    expect(allocation.status).toBe(201);

    const distribution = await post({
      kind: "settlement",
      lines: [
        { account: "patron_pool", debitCents: 50_000, creditCents: 0 },
        { account: "operating_surplus", debitCents: 0, creditCents: 50_000 },
      ],
    });
    expect(distribution.status).toBe(201);
    const distributionBody = (await distribution.json()) as { patronPoolBalanceCents: number };
    expect(distributionBody.patronPoolBalanceCents).toBe(0);
  });
});
