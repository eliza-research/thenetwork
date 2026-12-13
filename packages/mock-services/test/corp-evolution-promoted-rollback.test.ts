import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution promoted rollback", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("promoted canary refuses rollback", async () => {
    const proposal = await post("/mock/corp/evolution/proposals", { title: "x", changedPaths: ["src/a.ts"] });
    const pid = ((await proposal.json()) as { proposal: { id: string } }).proposal.id;
    await post(`/mock/corp/evolution/proposals/${pid}/gates`, { quint: true, dafny: true, sim: true, security: true });
    const merged = await post(`/mock/corp/evolution/proposals/${pid}/merge`, {});
    const cid = ((await merged.json()) as { canary: { id: string } }).canary.id;
    for (let i = 0; i < 4; i++) await post(`/mock/corp/evolution/canaries/${cid}/advance`, {});
    expect((await post(`/mock/corp/evolution/canaries/${cid}/rollback`, {})).status).toBe(409);
    const got = await (await fetch(`${mock.url}/mock/corp/evolution/canaries/${cid}`)).json() as { canary: { status: string } };
    expect(got.canary.status).toBe("promoted");
  });
});
