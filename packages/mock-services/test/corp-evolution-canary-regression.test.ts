import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution canary regression", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fractional invariant violations roll the canary back", async () => {
    const proposal = await post("/mock/corp/evolution/proposals", { title: "p", changedPaths: ["src/a.ts"] });
    const pid = ((await proposal.json()) as { proposal: { id: string } }).proposal.id;
    await post(`/mock/corp/evolution/proposals/${pid}/gates`, { quint: true, dafny: true, sim: true, security: true });
    const merged = await post(`/mock/corp/evolution/proposals/${pid}/merge`, {});
    const cid = ((await merged.json()) as { canary: { id: string } }).canary.id;
    const advanced = await post(`/mock/corp/evolution/canaries/${cid}/advance`, { invariantViolations: 0.5 });
    expect(advanced.status).toBe(409);
    expect(((await advanced.json()) as { canary: { status: string } }).canary.status).toBe("rolled_back");
  });
});
