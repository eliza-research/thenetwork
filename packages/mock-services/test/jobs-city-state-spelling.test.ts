import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("jobs city filter 'City, ST' spelling", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "jobs-city-state" };

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function searchJobs(city: string) {
    const res = await fetch(`${server.url}/mcp/jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_jobs", arguments: { city, limit: 50, page: 1 } },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { structuredContent: { results: Array<{ city: string }>; total: number } };
    };
    return body.result.structuredContent;
  }

  test("code-and-state spellings match the same jobs as the bare code", async () => {
    for (const [spelling, code] of [
      ["NYC, NY", "nyc"],
      ["SF, CA", "sf"],
      ["LA, CA", "la"],
      ["CHI, IL", "chicago"],
      ["MIA, FL", "miami"],
    ] as const) {
      const bare = await searchJobs(code);
      const withState = await searchJobs(spelling);
      expect(bare.total, code).toBeGreaterThan(0);
      expect(withState.total, spelling).toBe(bare.total);
      expect([...new Set(withState.results.map((j) => j.city))], spelling).toEqual([code]);
    }
  });
});
