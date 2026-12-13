import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution gates string", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("string gate receipts gate the proposal and a string false does not", async () => {
    const created = await post("/mock/corp/evolution/proposals", { title: "Patch", changedPaths: ["src/a.ts"] });
    const id = ((await created.json()) as { proposal: { id: string } }).proposal.id;
    const gated = await post(`/mock/corp/evolution/proposals/${id}/gates`, { quint: "true", dafny: " TRUE ", sim: "true", security: "true" });
    expect(((await gated.json()) as { allPassed: boolean; proposal: { status: string } }).allPassed).toBe(true);
    const failed = await post(`/mock/corp/evolution/proposals/${id}/gates`, { quint: "true", dafny: "false", sim: "true", security: "true" });
    expect(((await failed.json()) as { allPassed: boolean }).allPassed).toBe(false);
  });
});
