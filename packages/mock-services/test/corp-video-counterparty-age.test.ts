import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video counterparty age", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fractional ages refuse and a whole adult age creates", async () => {
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, counterpartyAge: 18.5 })).status).toBe(403);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, counterpartyAge: 30.5 })).status).toBe(403);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, counterpartyAge: 30 })).status).toBe(201);
  });
});
