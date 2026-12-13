import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("ops ids and amounts", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("refuses a negative Tremendous amount and trims record ids", async () => {
    const before = (await (await fetch(`${mock.url}/ops/tremendous/api/v2/funding_sources`)).json()) as { funding_sources: Array<{ meta: { available_cents: number } }> };
    const bad = await post("/ops/tremendous/api/v2/orders", { amount_cents: -500 });
    expect(bad.status).toBe(400);
    const after = (await (await fetch(`${mock.url}/ops/tremendous/api/v2/funding_sources`)).json()) as { funding_sources: Array<{ meta: { available_cents: number } }> };
    expect(after.funding_sources[0]!.meta.available_cents).toBe(before.funding_sources[0]!.meta.available_cents);
    const created = (await (await post("/ops/luma/public/v1/event/create", { name: " Meetup " })).json()) as { api_id: string; name: string };
    expect(created.name).toBe("Meetup");
    const got = await fetch(`${mock.url}/ops/luma/public/v1/event/get?api_id=${encodeURIComponent(` ${created.api_id} `)}`);
    expect(got.status).toBe(200);
    const pf = (await (await post(`/ops/printful/orders?confirm=${encodeURIComponent(" True ")}`, { external_id: " ext1 " })).json()) as { result: { status: string; external_id: string } };
    expect(pf.result.status).toBe("pending");
    expect(pf.result.external_id).toBe("ext1");
  });
});
