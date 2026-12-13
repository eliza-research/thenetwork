import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("stripe amount integer", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fractional cents refuse and refund reason validates", async () => {
    expect((await post("/ops/stripe/v1/payment_intents", { amount: 100.6, currency: "usd" })).status).toBe(400);
    const pi = await post("/ops/stripe/v1/payment_intents", { amount: 500, currency: "usd", confirm: true });
    const piId = ((await pi.json()) as { id: string }).id;
    expect((await post("/ops/stripe/v1/refunds", { payment_intent: piId, amount: 100.6 })).status).toBe(400);
    expect((await post("/ops/stripe/v1/refunds", { payment_intent: piId, amount: 100, reason: "banana" })).status).toBe(400);
    const ok = await post("/ops/stripe/v1/refunds", { payment_intent: piId, amount: 100, reason: " Duplicate " });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { reason: string }).reason).toBe("duplicate");
    expect((await post("/ops/stripe/v1/transfers", { amount: 10.5, currency: "usd", destination: "acct_mock" })).status).toBe(400);
  });
});
