import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("jobs MCP search_jobs pagination", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "jobs-page" };

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function searchJobs(limit: number, page: number) {
    const res = await fetch(`${server.url}/mcp/jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_jobs", arguments: { city: "nyc", limit, page } },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { structuredContent: { results: Array<{ id: string }>; total: number; page: number } };
    };
    return body.result.structuredContent;
  }

  test("page 2 returns the next jobs, not page 1 again, with the full matching total", async () => {
    const firstFour = await searchJobs(4, 1);
    expect(firstFour.results).toHaveLength(4);
    const page1 = await searchJobs(2, 1);
    const page2 = await searchJobs(2, 2);
    expect(page1.results.map((j) => j.id)).toEqual(firstFour.results.slice(0, 2).map((j) => j.id));
    expect(page2.page).toBe(2);
    expect(page2.results.map((j) => j.id)).toEqual(firstFour.results.slice(2, 4).map((j) => j.id));
    expect(page2.total).toBe(page1.total);
    expect(page2.total).toBeGreaterThan(2);
  });
});
