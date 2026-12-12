import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ATS job creation tag normalisation", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "jobs-tags" };
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST", headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);
  });
  afterAll(async () => { await server?.stop(true); });

  test("messy tags are trimmed, deduplicated and cleaned", async () => {
    const res = await fetch(`${server.url}/ats/greenhouse/v1/boards/acme/jobs`, {
      method: "POST", headers,
      body: JSON.stringify({
        title: "Engineer", city: "nyc",
        tags: [" React ", "react", "", "typescript", 42, null, { bad: true }],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { job: { tags: string[] } };
    expect(body.job.tags).toEqual(["React", "typescript"]);
  });
});
