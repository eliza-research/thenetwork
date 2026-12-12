import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Wellfound GraphQL limit variable", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "wellfound-limit" };
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST", headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);
  });
  afterAll(async () => { await server?.stop(true); });

  async function graphql(query: string, variables: Record<string, unknown>) {
    const res = await fetch(`${server.url}/jobs/wellfound/graphql`, {
      method: "POST", headers, body: JSON.stringify({ query, variables }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { data: { jobs?: unknown[]; cofounders?: unknown[] } };
  }

  test("limit=1 bounds jobs and cofounders", async () => {
    const jobs = await graphql("query { jobs }", { limit: 1 });
    expect(jobs.data.jobs).toHaveLength(1);
    const cofounders = await graphql("query { cofounders }", { limit: 1 });
    expect(cofounders.data.cofounders!.length).toBeLessThanOrEqual(1);
  });
  test("an oversized limit stays within the cap", async () => {
    const jobs = await graphql("query { jobs }", { limit: 10_000 });
    expect(jobs.data.jobs!.length).toBeLessThanOrEqual(25);
  });
});
