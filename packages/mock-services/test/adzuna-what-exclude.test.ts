import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("adzuna twin what_exclude filter", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "adzuna-what-exclude" };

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

  async function searchAdzuna(query: string) {
    const res = await fetch(`${server.url}/jobs/adzuna/v1/api/jobs/us/search/1${query}`, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      count: number;
      results: Array<{ id: string; title: string; description: string }>;
    };
  }

  test("what_exclude drops ads containing the excluded keyword", async () => {
    const baseline = await searchAdzuna("?results_per_page=50&where=New%20York&what=engineer");
    const baselineIds = baseline.results.map((j) => j.id);
    expect(baselineIds).toContain("job_nyc_06");
    expect(baselineIds).toContain("job_nyc_12");

    const filtered = await searchAdzuna(
      "?results_per_page=50&where=New%20York&what=engineer&what_exclude=rust",
    );
    const filteredIds = filtered.results.map((j) => j.id);
    expect(filteredIds).not.toContain("job_nyc_06");
    expect(filteredIds).not.toContain("job_nyc_12");
    expect(filtered.count).toBe(baseline.count - 2);
    for (const job of filtered.results) {
      expect(`${job.title} ${job.description}`.toLowerCase()).not.toContain("rust");
    }
  });

  test("empty what_exclude returns the unfiltered results", async () => {
    const baseline = await searchAdzuna("?results_per_page=50&where=New%20York&what=engineer");
    const empty = await searchAdzuna(
      "?results_per_page=50&where=New%20York&what=engineer&what_exclude=",
    );
    expect(empty.count).toBe(baseline.count);
    expect(empty.results.map((j) => j.id)).toEqual(baseline.results.map((j) => j.id));
  });
});
