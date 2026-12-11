import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Corp treasury ledger and minor-age guards", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("rejects non-numeric/NaN recipientAge bypasses on transfers", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const badAge = await fetch(`${mock.url}/mock/corp/treasury/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipientId: "u_1", amountCents: 1000, recipientAge: "15" }),
    });
    assert.equal(badAge.status, 403);
    assert.equal(((await badAge.json()) as { code: string }).code, "MINOR_PAYOUT_PROHIBITED");

    const nullAge = await fetch(`${mock.url}/mock/corp/treasury/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipientId: "u_1", amountCents: 1000, recipientAge: null }),
    });
    assert.equal(nullAge.status, 403);
    assert.equal(((await nullAge.json()) as { code: string }).code, "MINOR_PAYOUT_PROHIBITED");

    const stringMinor = await fetch(`${mock.url}/mock/corp/treasury/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipientId: "u_1", amountCents: 1000, isMinor: "true" }),
    });
    assert.equal(stringMinor.status, 403);
    assert.equal(((await stringMinor.json()) as { code: string }).code, "MINOR_PAYOUT_PROHIBITED");
  });

  it("rejects unsupported ledger kinds, negative line amounts, and negative pool balances", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const badKind = await fetch(`${mock.url}/mock/corp/treasury/ledger/entries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "bogus_kind", amountCents: 200 }),
    });
    assert.equal(badKind.status, 400);
    assert.equal(((await badKind.json()) as { code: string }).code, "INVALID_KIND");

    const negLine = await fetch(`${mock.url}/mock/corp/treasury/ledger/entries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "ownership_allocation",
        lines: [
          { account: "operating_surplus", debitCents: -100, creditCents: 0 },
          { account: "patron_pool", debitCents: 0, creditCents: 100 },
          { account: "capital_pool", debitCents: 0, creditCents: 100 },
        ],
      }),
    });
    assert.equal(negLine.status, 400);
    assert.equal(((await negLine.json()) as { code: string }).code, "INVALID_LEDGER_LINE");

    const overdrawPool = await fetch(`${mock.url}/mock/corp/treasury/ledger/entries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "adjustment",
        lines: [
          { account: "patron_pool", debitCents: 999999999, creditCents: 0 },
          { account: "operating_surplus", debitCents: 0, creditCents: 999999999 },
        ],
      }),
    });
    assert.equal(overdrawPool.status, 400);
    assert.equal(((await overdrawPool.json()) as { code: string }).code, "INSUFFICIENT_POOL_BALANCE");
  });
});
