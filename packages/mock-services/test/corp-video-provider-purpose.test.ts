import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video provider and purpose", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("unknown provider or purpose and string minor flag refuse", async () => {
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, provider: "banana" })).status).toBe(400);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, purpose: "banana" })).status).toBe(400);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, isMinor: "true" })).status).toBe(403);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: true, provider: "tavus", purpose: "support" })).status).toBe(201);
  });
});
