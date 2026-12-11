import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Stripe twin transfer reversal bounds and safe URI decoding", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("rejects non-positive, over-remaining, and exhausted transfer reversals", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const acctRes = await fetch(`${mock.url}/ops/stripe/v1/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "host@example.com" }),
    });
    const acct = (await acctRes.json()) as { id: string };

    const trRes = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 3000, currency: "usd", destination: acct.id }),
    });
    const tr = (await trRes.json()) as { id: string };

    const zeroRev = await fetch(`${mock.url}/ops/stripe/v1/transfers/${tr.id}/reversals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 0 }),
    });
    assert.equal(zeroRev.status, 400);
    assert.equal(((await zeroRev.json()) as { error: { code: string } }).error.code, "parameter_invalid_integer");

    const overRev = await fetch(`${mock.url}/ops/stripe/v1/transfers/${tr.id}/reversals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 5000 }),
    });
    assert.equal(overRev.status, 400);
    assert.equal(((await overRev.json()) as { error: { code: string } }).error.code, "amount_too_large");

    const fullRev = await fetch(`${mock.url}/ops/stripe/v1/transfers/${tr.id}/reversals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: 3000 }),
    });
    assert.equal(fullRev.status, 200);

    const afterFull = await fetch(`${mock.url}/ops/stripe/v1/transfers/${tr.id}/reversals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(afterFull.status, 400);
    assert.equal(((await afterFull.json()) as { error: { code: string } }).error.code, "transfer_already_reversed");
  });

  it("returns 400 invalid_request for malformed percent-encoding in route parameters", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    for (const [method, path] of [
      ["GET", "/ops/stripe/v1/accounts/%E0%A4%A"],
      ["GET", "/ops/stripe/v1/payment_intents/%E0%A4%A"],
      ["POST", "/ops/stripe/v1/payment_intents/%E0%A4%A/confirm"],
      ["GET", "/ops/stripe/v1/transfers/%E0%A4%A"],
      ["POST", "/ops/stripe/v1/transfers/%E0%A4%A/reversals"],
    ] as const) {
      const res = await fetch(`${mock.url}${path}`, { method });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "invalid_request");
    }
  });
});
