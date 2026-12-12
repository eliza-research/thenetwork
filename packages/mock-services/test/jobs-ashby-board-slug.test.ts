import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Ashby board slug normalisation", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "jobs-ashby-slug" };
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST", headers, body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);
  });
  afterAll(async () => { await server?.stop(true); });

  test("a job created with boardSlug Acme is listed on the acme board", async () => {
    const created = await fetch(`${server.url}/ats/ashby/posting-api/jobs`, {
      method: "POST", headers, body: JSON.stringify({ boardSlug: "Acme", title: "Slug Role" }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const board = await fetch(`${server.url}/ats/ashby/posting-api/job-board/acme`, { headers });
    expect(board.status).toBe(200);
    const body = (await board.json()) as { jobs: Array<{ id: string }> };
    expect(body.jobs.map(j => j.id)).toContain(id);
  });
});
