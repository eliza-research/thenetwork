import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution unknown cluster", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("a proposal naming no accepted cluster refuses", async () => {
    const bad = await post("/mock/corp/evolution/proposals", { title: "x", changedPaths: ["src/a.ts"], clusterId: "evo_cls_nope" });
    expect(bad.status).toBe(400);
    const cluster = await post("/mock/corp/evolution/clusters", { k: 30, topic: "want" });
    const cid = ((await cluster.json()) as { cluster: { id: string } }).cluster.id;
    expect((await post("/mock/corp/evolution/proposals", { title: "x", changedPaths: ["src/a.ts"], clusterId: cid })).status).toBe(201);
  });
});
