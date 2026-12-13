import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution gates downgrade", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("failing gates after a pass reopen the proposal", async () => {
    const proposal = await post("/mock/corp/evolution/proposals", { title: "x", changedPaths: ["src/a.ts"] });
    const pid = ((await proposal.json()) as { proposal: { id: string } }).proposal.id;
    const passed = await post(`/mock/corp/evolution/proposals/${pid}/gates`, { quint: true, dafny: true, sim: true, security: true });
    expect(((await passed.json()) as { proposal: { status: string } }).proposal.status).toBe("gated");
    const failed = await post(`/mock/corp/evolution/proposals/${pid}/gates`, { quint: true, dafny: false, sim: true, security: true });
    expect(((await failed.json()) as { proposal: { status: string } }).proposal.status).toBe("open");
  });
});
