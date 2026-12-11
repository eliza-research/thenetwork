import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("upwork city filter 'City, ST' spelling", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "upwork-city-state" };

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

  async function listJobs(city: string) {
    const res = await fetch(
      `${server.url}/exchange/upwork/jobs?city=${encodeURIComponent(city)}&limit=50`,
      { headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jobs: Array<{ id: string; city: string; remote: boolean }>;
      total: number;
    };
    return body;
  }

  test("code-and-state spellings filter like the bare code, not every city", async () => {
    for (const [spelling, code] of [
      ["NYC, NY", "nyc"],
      ["SF, CA", "sf"],
      ["LA, CA", "la"],
      ["CHI, IL", "chicago"],
      ["MIA, FL", "miami"],
    ] as const) {
      const bare = await listJobs(code);
      const withState = await listJobs(spelling);
      expect(bare.total, code).toBeGreaterThan(0);
      expect(withState.jobs.map((j) => j.id), spelling).toEqual(bare.jobs.map((j) => j.id));
      for (const job of withState.jobs) {
        expect(job.city === code || job.remote, `${spelling}: ${job.id}`).toBe(true);
      }
    }
  });
});
