import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video tool alias", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("name alias records the tool call", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true });
    const id = ((await created.json()) as { session: { id: string } }).session.id;
    const call = await post(`/mock/corp/video-avatar/sessions/${id}/tool-calls`, { name: " search " });
    expect(call.status).toBe(201);
    expect(((await call.json()) as { toolCall: { toolName: string } }).toolCall.toolName).toBe("search");
  });
});
