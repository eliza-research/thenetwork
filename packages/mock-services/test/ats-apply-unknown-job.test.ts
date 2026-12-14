import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

async function applyGreenhouse(board: string, jobId: string) {
  const res = await fetch(
    `${mock.url}/ats/greenhouse/v1/boards/${board}/jobs/${jobId}/applications`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ first_name: "Ada", email: "ada@example.test" }),
    },
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function applyLever(board: string, jobId: string) {
  const res = await fetch(`${mock.url}/ats/lever/v0/postings/${board}/${jobId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Ada", email: "ada@example.test" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function applyAshby(body: Record<string, unknown>) {
  const res = await fetch(`${mock.url}/ats/ashby/posting-api/application.submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function registerSink() {
  const res = await fetch(`${mock.url}/_mock/webhooks/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      service: "jobs",
      url: `${mock.url}/webhooks-sink/jobs-check`,
      secret: "ats_apply_test_secret",
    }),
  });
  expect(res.status).toBe(201);
}

async function submittedCount(): Promise<number> {
  const res = await fetch(`${mock.url}/_mock/webhooks`);
  const body = (await res.json()) as Record<string, any>;
  const entries: Array<Record<string, any>> =
    body.history ?? body.deliveries ?? body.webhooks ?? body.entries ?? [];
  return entries.filter(
    (entry) => entry.service === "jobs" && entry.eventType === "application.submitted",
  ).length;
}

describe("ats apply rejects unknown or out-of-board jobs", () => {
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs });
    await registerSink();
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
    await registerSink();
  });

  test("greenhouse rejects an unknown job", async () => {
    const res = await applyGreenhouse("acme", "job_nope_99");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("job_not_found");
    expect(res.body.jobId).toBe("job_nope_99");
    expect(await submittedCount()).toBe(0);
  });

  test("greenhouse accepts a job on its own board", async () => {
    const res = await applyGreenhouse("acme", "job_nyc_02");
    expect(res.status).toBe(201);
    expect(res.body.application.jobId).toBe("job_nyc_02");
    expect(res.body.application.status).toBe("applied");
    expect(await submittedCount()).toBe(1);
  });

  test("greenhouse rejects a job from another board", async () => {
    const res = await applyGreenhouse("acme", "job_nyc_01");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("job_not_found");
    expect(await submittedCount()).toBe(0);
  });

  test("greenhouse rejects a lever job", async () => {
    const res = await applyGreenhouse("acme", "job_nyc_06");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("job_not_found");
    expect(await submittedCount()).toBe(0);
  });

  test("lever rejects unknown and out-of-board jobs but accepts its own", async () => {
    const unknown = await applyLever("foundry", "job_nope_99");
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe("job_not_found");
    const otherBoard = await applyLever("marigold", "job_nyc_06");
    expect(otherBoard.status).toBe(404);
    expect(otherBoard.body.error).toBe("job_not_found");
    expect(await submittedCount()).toBe(0);
    const own = await applyLever("foundry", "job_nyc_06");
    expect(own.status).toBe(201);
    expect(await submittedCount()).toBe(1);
  });

  test("ashby rejects unknown and non-ashby jobs but accepts its own", async () => {
    const unknown = await applyAshby({ jobPostingId: "job_nope_99", name: "Ada" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe("job_not_found");
    const otherPlatform = await applyAshby({ jobPostingId: "job_nyc_02", name: "Ada" });
    expect(otherPlatform.status).toBe(404);
    expect(otherPlatform.body.error).toBe("job_not_found");
    expect(await submittedCount()).toBe(0);
    const own = await applyAshby({ jobPostingId: "job_nyc_04", name: "Ada" });
    expect(own.status).toBe(201);
    expect(await submittedCount()).toBe(1);
  });

  test("ashby rejects an application with no jobPostingId", async () => {
    const res = await applyAshby({ name: "Ada" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("job_not_found");
    expect(await submittedCount()).toBe(0);
  });
});
