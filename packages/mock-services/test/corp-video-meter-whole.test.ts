import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video meter whole numbers", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fractional minutes, rate and cap refuse", async () => {
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, perMinuteCostCents: 9.6 })).status).toBe(400);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, maxCallCostCents: 100.6 })).status).toBe(400);
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true });
    const id = ((await created.json()) as { session: { id: string } }).session.id;
    expect((await post(`/mock/corp/video-avatar/sessions/${id}/meter`, { minutes: 0.5 })).status).toBe(400);
    const metered = await post(`/mock/corp/video-avatar/sessions/${id}/meter`, { minutes: 2 });
    expect(metered.status).toBe(200);
    expect(((await metered.json()) as { session: { meteredMinutes: number } }).session.meteredMinutes).toBe(2);
  });
});
