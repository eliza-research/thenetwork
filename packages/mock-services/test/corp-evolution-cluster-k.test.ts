import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution cluster k", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fractional or huge k and unknown cluster refuse", async () => {
    expect((await post("/mock/corp/evolution/clusters", { k: 10.9, topic: "x" })).status).toBe(400);
    expect((await post("/mock/corp/evolution/clusters", { k: 1e15, topic: "x" })).status).toBe(400);
    const cluster = await post("/mock/corp/evolution/clusters", { k: 25, topic: "x" });
    expect(cluster.status).toBe(201);
    const id = ((await cluster.json()) as { cluster: { id: string } }).cluster.id;
    expect((await post("/mock/corp/evolution/proposals", { title: "p", changedPaths: ["src/a.ts"], clusterId: "nope" })).status).toBe(400);
    expect((await post("/mock/corp/evolution/proposals", { title: "p", changedPaths: ["src/a.ts"], clusterId: id })).status).toBe(201);
  });
});
