import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video meter negative", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("explicit negative minutes refuse and omitted minutes still end", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true, counterpartyAge: 30 });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { session: { id: string } }).session.id;
    expect((await post(`/mock/corp/video-avatar/sessions/${id}/meter`, { minutes: -5 })).status).toBe(400);
    expect((await post(`/mock/corp/video-avatar/sessions/${id}/meter`, { minutes: 0 })).status).toBe(400);
    expect((await post(`/mock/corp/video-avatar/sessions/${id}/end`, {})).status).toBe(200);
  });
});
