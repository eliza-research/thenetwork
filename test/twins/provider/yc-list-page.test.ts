import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("YC jobs and cofounders lists page past the limit", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }),
    });
  });

  async function listJobs(query: string) {
    const res = await fetch(`${mock.url}/jobs/yc/jobs${query}`);
    return (await res.json()) as {
      jobs: Array<{ id: string }>;
      total: number;
      page: number;
    };
  }

  async function listCofounders(query: string) {
    const res = await fetch(`${mock.url}/jobs/yc/cofounders${query}`);
    return (await res.json()) as {
      cofounders: Array<{ id: string }>;
      total: number;
      page: number;
    };
  }

  it("reports the full job count and pages past the limit", async () => {
    const first = await listJobs("?limit=2");
    expect(first.total).toBe(5);
    expect(first.page).toBe(1);
    expect(first.jobs).toHaveLength(2);

    const second = await listJobs("?limit=2&page=2");
    expect(second.total).toBe(5);
    expect(second.page).toBe(2);
    expect(second.jobs).toHaveLength(2);
    expect(second.jobs.map((j) => j.id)).not.toEqual(first.jobs.map((j) => j.id));

    const third = await listJobs("?limit=2&page=3");
    expect(third.total).toBe(5);
    expect(third.page).toBe(3);
    expect(third.jobs).toHaveLength(1);
    expect(third.jobs[0]!.id).not.toBe(first.jobs[0]!.id);
    expect(third.jobs[0]!.id).not.toBe(second.jobs[0]!.id);
  });

  it("reports the full cofounder count and pages past the limit", async () => {
    const first = await listCofounders("?limit=2");
    expect(first.total).toBe(5);
    expect(first.page).toBe(1);
    expect(first.cofounders).toHaveLength(2);

    const second = await listCofounders("?limit=2&page=2");
    expect(second.total).toBe(5);
    expect(second.page).toBe(2);
    expect(second.cofounders).toHaveLength(2);
    expect(second.cofounders.map((c) => c.id)).not.toEqual(first.cofounders.map((c) => c.id));

    const third = await listCofounders("?limit=2&page=3");
    expect(third.total).toBe(5);
    expect(third.page).toBe(3);
    expect(third.cofounders).toHaveLength(1);
  });

  it("keeps the default first page unchanged", async () => {
    const jobs = await listJobs("");
    expect(jobs.total).toBe(5);
    expect(jobs.page).toBe(1);
    expect(jobs.jobs).toHaveLength(5);

    const cofounders = await listCofounders("");
    expect(cofounders.total).toBe(5);
    expect(cofounders.page).toBe(1);
    expect(cofounders.cofounders).toHaveLength(5);
  });
});
