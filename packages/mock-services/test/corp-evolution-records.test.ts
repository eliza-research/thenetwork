import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution records", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("blank topic/title fall back and samples/paths dedupe", async () => {
    const cluster = await post("/mock/corp/evolution/clusters", { k: 30, topic: "  ", samples: [" a ", "a", "", 7] });
    expect(cluster.status).toBe(201);
    const c = ((await cluster.json()) as { cluster: { topic: string; samples: string[] } }).cluster;
    expect(c.topic).toBe("unmet_want");
    expect(c.samples).toEqual(["a"]);
    const proposal = await post("/mock/corp/evolution/proposals", { title: " ", changedPaths: ["src/a.ts", " src/a.ts ", null] });
    expect(proposal.status).toBe(201);
    const p = ((await proposal.json()) as { proposal: { title: string; changedPaths: string[] } }).proposal;
    expect(p.title).toBe("Autonomous improvement patch");
    expect(p.changedPaths).toEqual(["src/a.ts"]);
  });
});
