import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp github state", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("repo case and leading zeros read back and deployments cannot rewind", async () => {
    const created = await post("/mock/corp/github/repos/Owner/Repo/pulls", { title: "  ", changedPaths: ["a.ts", " a.ts ", 7] });
    expect(created.status).toBe(201);
    const got = await fetch(`${mock.url}/mock/corp/github/repos/owner/repo/pulls/001`);
    expect(got.status).toBe(200);
    const dep = await post("/mock/corp/github/repos/Owner/Repo/deployments", {});
    const depId = ((await dep.json()) as { deployment: { id: string } }).deployment.id;
    expect((await post(`/mock/corp/github/repos/owner/repo/deployments/${depId}/statuses`, { state: "success" })).status).toBe(201);
    expect((await post(`/mock/corp/github/repos/owner/repo/deployments/${depId}/statuses`, { state: "pending" })).status).toBe(409);
    expect((await post(`/mock/corp/github/repos/other/repo/deployments/${depId}/statuses`, { state: "success" })).status).toBe(404);
  });
});
