import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("YC list page numbers", () => {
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
    return (await res.json()) as { jobs: Array<{ id: string }>; total: number; page: number };
  }

  it("reads limit and page as decimal integers only", async () => {
    const first = await listJobs("?limit=2");
    expect(first.jobs).toHaveLength(2);
    expect(first.page).toBe(1);

    const fractionalLimit = await listJobs("?limit=2.5");
    expect(fractionalLimit.jobs).toHaveLength(5);
    expect(fractionalLimit.page).toBe(1);

    const fractionalPage = await listJobs("?limit=2&page=1.5");
    expect(fractionalPage.jobs.map((j) => j.id)).toEqual(first.jobs.map((j) => j.id));
    expect(fractionalPage.page).toBe(1);

    const hexLimit = await listJobs("?limit=0x2");
    expect(hexLimit.jobs).toHaveLength(5);

    const infinitePage = await listJobs("?limit=2&page=Infinity");
    expect(infinitePage.jobs.map((j) => j.id)).toEqual(first.jobs.map((j) => j.id));
    expect(infinitePage.page).toBe(1);

    const second = await listJobs("?limit=2&page=2");
    expect(second.jobs).toHaveLength(2);
    expect(second.page).toBe(2);
    expect(second.jobs.map((j) => j.id)).not.toEqual(first.jobs.map((j) => j.id));
  });
});
