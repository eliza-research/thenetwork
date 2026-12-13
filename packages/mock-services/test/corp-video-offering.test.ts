import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video avatar offering", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("reg-d-506b spelling hits the human-only gate and negative minutes refuse", async () => {
    const blocked = await post("/mock/corp/video-avatar/sessions", { disclosed: true, offeringMode: "reg-d-506b" });
    expect(blocked.status).toBe(403);
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true, purpose: "sponsor-pitch", perMinuteCostCents: 0.4, counterpartyName: "  " });
    expect(created.status).toBe(201);
    const session = ((await created.json()) as { session: { id: string; purpose: string; perMinuteCostCents: number; counterpartyName: string } }).session;
    expect(session.purpose).toBe("sponsor_pitch");
    expect(session.perMinuteCostCents).toBe(1);
    expect(session.counterpartyName).toBe("Prospect");
    expect((await post(`/mock/corp/video-avatar/sessions/${session.id}/meter`, { minutes: -5 })).status).toBe(400);
  });
});
