import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("wda session trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("resolves a padded session id and refuses a blank bundle id", async () => {
    const created = (await (await post("/wda/session", {})).json()) as { sessionId: string };
    const padded = encodeURIComponent(` ${created.sessionId} `);
    const blank = await post(`/wda/session/${padded}/wda/apps/launch`, { bundleId: "   " });
    expect(blank.status).toBe(400);
    const launch = await post(`/wda/session/${padded}/wda/apps/launch`, { bundleId: " com.example.app " });
    expect(launch.status).toBe(200);
    expect(((await launch.json()) as { sessionId: string }).sessionId).toBe(created.sessionId);
    const keys = await post(`/wda/session/${padded}/wda/keys`, { value: "hi" });
    expect(keys.status).toBe(200);
    const del = await fetch(`${mock.url}/wda/session/${padded}`, { method: "DELETE" });
    expect(del.status).toBe(200);
  });
});
