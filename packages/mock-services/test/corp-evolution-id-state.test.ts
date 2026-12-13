import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution id and state", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("padded proposal id resolves and a failing gate re-run reopens it", async () => {
    const created = await post("/mock/corp/evolution/proposals", { title: "Patch", changedPaths: ["src/a.ts"] });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { proposal: { id: string } }).proposal.id;
    const padded = encodeURIComponent(` ${id} `);
    const gated = await post(`/mock/corp/evolution/proposals/${padded}/gates`, { quint: true, dafny: true, sim: true, security: true });
    expect(gated.status).toBe(200);
    expect(((await gated.json()) as { proposal: { status: string } }).proposal.status).toBe("gated");
    const failed = await post(`/mock/corp/evolution/proposals/${id}/gates`, { quint: true, dafny: false, sim: true, security: true });
    expect(((await failed.json()) as { proposal: { status: string } }).proposal.status).toBe("open");
  });
});
