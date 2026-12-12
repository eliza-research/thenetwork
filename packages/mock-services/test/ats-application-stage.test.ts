import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("ATS application stage updates", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "ats-stage" };

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 13, 5, 0, 0) });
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

  async function createApplication(): Promise<string> {
    const res = await fetch(`${server.url}/ats/greenhouse/v1/boards/acme/jobs/job_gh_1/applications`, {
      method: "POST",
      headers,
      body: JSON.stringify({ first_name: "Ada", email: "ada@example.test" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    return body.id;
  }

  async function stage(id: string, status: string) {
    const res = await fetch(`${server.url}/ats/greenhouse/applications/${id}/stage`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  test("unknown status is 400 and a decided application cannot be rewound", async () => {
    const id = await createApplication();

    const banana = await stage(id, "banana");
    expect(banana.status).toBe(400);
    expect(banana.body.error).toBe("invalid_status");

    // Normal walk still works.
    expect((await stage(id, "screening")).status).toBe(200);
    expect((await stage(id, "interview")).status).toBe(200);
    const hired = await stage(id, "hired");
    expect(hired.status).toBe(200);
    expect(hired.body.application.status).toBe("hired");

    const rewind = await stage(id, "applied");
    expect(rewind.status).toBe(409);
    expect(rewind.body.error).toBe("application_already_decided");

    // Re-asserting the same terminal status stays 200.
    expect((await stage(id, "hired")).status).toBe(200);
  });

  test("a rejected application cannot move to interview", async () => {
    const id = await createApplication();
    expect((await stage(id, "rejected")).status).toBe(200);
    const revive = await stage(id, "interview");
    expect(revive.status).toBe(409);
    expect(revive.body.error).toBe("application_already_decided");
  });
});
