import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("dub destination scheme", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("refuses non-web destination schemes on create and update", async () => {
    expect((await post("/ops/dub/links", { url: "javascript:alert(1)", key: "bad1" })).status).toBe(400);
    expect((await post("/ops/dub/links", { url: "data:text/html,hi", key: "bad2" })).status).toBe(400);
    const created = await post("/ops/dub/links", { url: "https://example.com", key: "good1" });
    expect(created.status).toBe(200);
    const link = await created.json() as { id: string };
    const patched = await fetch(`${mock.url}/ops/dub/links/${link.id}`, { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "javascript:alert(1)" }) });
    expect(patched.status).toBe(400);
  });
});
