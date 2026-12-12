import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ATS stage platform scoping", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "ats-stage-platform" };

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 13, 5, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST", headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);
  });
  afterAll(async () => { await server?.stop(true); });

  test("a Greenhouse application cannot be staged via the Lever path", async () => {
    const created = await fetch(`${server.url}/ats/greenhouse/v1/boards/acme/jobs/job_gh_1/applications`, {
      method: "POST", headers,
      body: JSON.stringify({ first_name: "Ada", email: "ada@example.test" }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const wrong = await fetch(`${server.url}/ats/lever/applications/${id}/stage`, {
      method: "PATCH", headers, body: JSON.stringify({ status: "interview" }),
    });
    expect(wrong.status).toBe(404);

    const right = await fetch(`${server.url}/ats/greenhouse/applications/${id}/stage`, {
      method: "PATCH", headers, body: JSON.stringify({ status: "screening" }),
    });
    expect(right.status).toBe(200);
    const body = (await right.json()) as any;
    expect(body.application.status).toBe("screening");
    expect(body.application.platform).toBe("greenhouse");
  });
});
