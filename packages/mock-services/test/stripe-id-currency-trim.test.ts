import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("stripe id and currency trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  test("padded currency normalises and padded ids find the payment intent", async () => {
    const created = await fetch(`${mock.url}/ops/stripe/v1/payment_intents`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ amount: "500", currency: " USD " }).toString(),
    });
    expect(created.status).toBe(200);
    const pi = await created.json() as { id: string; currency: string };
    expect(pi.currency).toBe("usd");
    const got = await fetch(`${mock.url}/ops/stripe/v1/payment_intents/${encodeURIComponent(` ${pi.id} `)}`);
    expect(got.status).toBe(200);
    const refund = await fetch(`${mock.url}/ops/stripe/v1/refunds`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payment_intent: ` ${pi.id} `, amount: "100" }).toString(),
    });
    expect(refund.status).toBe(200);
    const body = await refund.json() as { payment_intent: string; currency: string };
    expect(body.payment_intent).toBe(pi.id);
    expect(body.currency).toBe("usd");
  });
});
