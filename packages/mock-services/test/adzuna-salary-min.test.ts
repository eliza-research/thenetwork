import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type AdzunaPayload = {
  count: number;
  results: Array<{ id: string; salary_min: number; salary_max: number }>;
};

async function searchAdzuna(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<AdzunaPayload> {
  const res = await fetch(`${server.url}/jobs/adzuna/v1/api/jobs/us/search/1${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as AdzunaPayload;
}

describe("adzuna twin salary_min filter", () => {
  let server: MockServicesServer;
  const session = "adzuna-salary-min";

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("salary_min above every advertised salary_max returns no ads", async () => {
    const baseline = await searchAdzuna(server, session, "?results_per_page=50");
    expect(baseline.count).toBeGreaterThan(0);
    expect(baseline.results.length).toBeGreaterThan(0);
    const maxSalary = Math.max(...baseline.results.map((r) => r.salary_max));

    const filtered = await searchAdzuna(
      server,
      session,
      `?results_per_page=50&salary_min=${maxSalary + 1}`,
    );
    expect(filtered.count).toBe(0);
    expect(filtered.results).toEqual([]);
  });

  test("salary_min at or below the advertised range keeps the ads", async () => {
    const baseline = await searchAdzuna(server, session, "?results_per_page=50");
    const minSalary = Math.min(...baseline.results.map((r) => r.salary_min));

    const filtered = await searchAdzuna(
      server,
      session,
      `?results_per_page=50&salary_min=${minSalary}`,
    );
    expect(filtered.count).toBe(baseline.count);
    expect(filtered.results.map((r) => r.id)).toEqual(baseline.results.map((r) => r.id));
    expect(filtered.results.every((r) => r.salary_max >= minSalary)).toBe(true);
  });
});
