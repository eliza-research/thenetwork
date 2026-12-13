import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("jobs mcp and intros", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("padded method reads, invalid sinceIso refuses and intro fields fall back", async () => {
    const list = await post("/mcp/jobs", { jsonrpc: "2.0", id: 1, method: " tools/list " });
    expect(((await list.json()) as { result?: unknown }).result).toBeDefined();
    const changes = await post("/mcp/jobs", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: " get_job_changes ", arguments: { sinceIso: "banana" } } });
    expect(((await changes.json()) as { error?: unknown }).error).toBeDefined();
    const intro = await post("/jobs/wellfound/intros", { targetId: "  ", note: " ", fromName: " " });
    expect(intro.status).toBe(201);
    const introBody = ((await intro.json()) as { intro: { fromName: string; message: string } }).intro;
    expect(introBody.fromName).toBe("Candidate");
    expect(introBody.message).toBe("Interested in connecting on Wellfound.");
  });
});
