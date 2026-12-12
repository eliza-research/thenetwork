import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("jobs fractional page sizes", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "jobs-fractional-limit" };
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST", headers, body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);
  });
  afterAll(async () => { await server?.stop(true); });

  test("Indeed limit=2.9 returns at most 2 jobs", async () => {
    const res = await fetch(`${server.url}/jobs/indeed/v1/search?city=nyc&limit=2.9`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobs: unknown[] };
    expect(body.jobs).toHaveLength(2);
  });
});
