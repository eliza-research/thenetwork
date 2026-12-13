import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution signoff automerge", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("the first sign-off stands and string autoMerge blocks the protected merge", async () => {
    const created = await post("/mock/corp/evolution/proposals", { title: "Patch", changedPaths: ["AGENTS.md"] });
    const id = ((await created.json()) as { proposal: { id: string } }).proposal.id;
    expect((await post(`/mock/corp/evolution/proposals/${id}/gates`, { quint: true, dafny: true, sim: true, security: true })).status).toBe(200);
    expect((await post(`/mock/corp/evolution/proposals/${id}/signoff`, { reviewer: "maintainer-a" })).status).toBe(200);
    expect((await post(`/mock/corp/evolution/proposals/${id}/signoff`, { reviewer: "maintainer-b" })).status).toBe(409);
    expect((await post(`/mock/corp/evolution/proposals/${id}/merge`, { autoMerge: "true" })).status).toBe(403);
    expect((await post(`/mock/corp/evolution/proposals/${id}/merge`, {})).status).toBe(201);
  });
});
