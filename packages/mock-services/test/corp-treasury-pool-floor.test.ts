import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp-treasury pool balance floor and minor-age fail-closed guard", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ seed: 188, quiet: true });
  });

  afterAll(async () => {
    await mock?.stop();
  });

  it("rejects balanced ledger entries that would drive patron_pool or capital_pool negative", async () => {
    const auth = {
      "content-type": "application/json",
      authorization: "Bearer sim-corp-treasury-key",
    };

    const seedRes = await fetch(`${mock.url}/mock/corp/treasury/ledger/entries`, {
      method: "POST",
      headers: { ...auth, "idempotency-key": "pool-floor-seed" },
      body: JSON.stringify({ amountCents: 1000, memo: "initial split" }),
    });
    expect(seedRes.status).toBe(201);
    const seeded = (await seedRes.json()) as {
      patronPoolBalanceCents: number;
      capitalPoolBalanceCents: number;
    };
    expect(seeded.patronPoolBalanceCents).toBe(500);
    expect(seeded.capitalPoolBalanceCents).toBe(500);

    const overdrawRes = await fetch(`${mock.url}/mock/corp/treasury/ledger/entries`, {
      method: "POST",
      headers: { ...auth, "idempotency-key": "pool-floor-overdraw" },
      body: JSON.stringify({
        kind: "adjustment",
        memo: "overdraw patron pool",
        lines: [
          { account: "patron_pool", debitCents: 700, creditCents: 0 },
          { account: "operating_surplus", debitCents: 0, creditCents: 700 },
        ],
      }),
    });
    expect(overdrawRes.status).toBe(400);
    const overdraw = (await overdrawRes.json()) as { ok: boolean; code: string };
    expect(overdraw.ok).toBe(false);
    expect(overdraw.code).toBe("INSUFFICIENT_POOL_BALANCE");

    const ledgerRes = await fetch(`${mock.url}/mock/corp/treasury/ledger`, {
      headers: { authorization: "Bearer sim-corp-treasury-key" },
    });
    expect(ledgerRes.status).toBe(200);
    const ledger = (await ledgerRes.json()) as {
      patronPoolBalanceCents: number;
      capitalPoolBalanceCents: number;
      entries: unknown[];
    };
    expect(ledger.patronPoolBalanceCents).toBe(500);
    expect(ledger.capitalPoolBalanceCents).toBe(500);
    expect(ledger.entries).toHaveLength(1);
  });

  it("fails closed with 403 MINOR_PAYOUT_PROHIBITED when recipientAge is non-numeric or isMinor is non-false", async () => {
    const auth = {
      "content-type": "application/json",
      authorization: "Bearer sim-corp-treasury-key",
    };

    for (const [idx, payload] of [
      { recipientId: "u-str", amountCents: 500, recipientAge: "14" },
      { recipientId: "u-null", amountCents: 500, recipientAge: null },
      { recipientId: "u-flag", amountCents: 500, isMinor: "true" },
    ].entries()) {
      const res = await fetch(`${mock.url}/mock/corp/treasury/transfers`, {
        method: "POST",
        headers: { ...auth, "idempotency-key": `minor-guard-${idx}` },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { ok: boolean; code: string };
      expect(body.ok).toBe(false);
      expect(body.code).toBe("MINOR_PAYOUT_PROHIBITED");
    }
  });
});
