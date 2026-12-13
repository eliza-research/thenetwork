import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("jobs id trimming", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "jobs-trim" };
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, { method: "POST", headers, body: JSON.stringify({ profile: "default", cities: ["nyc"] }) });
    expect(seedRes.status).toBe(200);
  });
  afterAll(async () => { await server?.stop(true); });
  async function call(name: string, args: Record<string, unknown>) {
    const res = await fetch(`${server.url}/mcp/jobs`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    expect(res.status).toBe(200);
    return res.json() as Promise<any>;
  }
  test("a padded job id fetches and drafts the same job", async () => {
    const search = await call("search_jobs", { city: "nyc", limit: 1, page: 1 });
    const id = search.result.structuredContent.results[0].id as string;
    const got = await call("get_job", { jobId: ` ${id} ` });
    expect(got.result.structuredContent.job.id).toBe(id);
    const draft = await call("draft_application", { jobId: ` ${id} `, candidateSummary: "Fit" });
    expect(draft.result.structuredContent.job.id).toBe(id);
  });
});
