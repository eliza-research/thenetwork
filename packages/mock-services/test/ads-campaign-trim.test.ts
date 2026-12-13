import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("ads campaign trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("padded PAUSED creates a paused Meta campaign and padded id updates it", async () => {
    const created = await post("/ads/meta/v21.0/act_123/campaigns", { name: " Launch ", status: " PAUSED ", daily_budget: 1234.6, special_ad_categories: [" HOUSING ", "HOUSING", ""] });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string; special_ad_categories: string[] };
    expect(body.special_ad_categories).toEqual(["HOUSING"]);
    const updated = await post(`/ads/meta/v21.0/${encodeURIComponent(` ${body.id} `)}`, { status: " active " });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { status: string; daily_budget: number }).daily_budget).toBe(1235);
  });
});
