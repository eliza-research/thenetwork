import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("stripe reversal and webhook", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("zero reversal refuses and webhook events dedupe", async () => {
    const transfer = await post("/ops/stripe/v1/transfers", { amount: 500, currency: "usd", destination: "acct_mock" });
    expect(transfer.status).toBe(200);
    const transferId = ((await transfer.json()) as { id: string }).id;
    expect((await post(`/ops/stripe/v1/transfers/${transferId}/reversals`, { amount: 0 })).status).toBe(400);
    expect((await post(`/ops/stripe/v1/transfers/${transferId}/reversals`, { amount: 9999 })).status).toBe(400);
    const hook = await post("/ops/stripe/v1/webhook_endpoints", { url: " https://example.test/hook ", enabled_events: [" charge.refunded ", "charge.refunded", "", 7] });
    expect(hook.status).toBe(200);
    const hookBody = (await hook.json()) as { url: string; enabled_events: string[] };
    expect(hookBody.url).toBe("https://example.test/hook");
    expect(hookBody.enabled_events).toEqual(["charge.refunded"]);
  });
});
