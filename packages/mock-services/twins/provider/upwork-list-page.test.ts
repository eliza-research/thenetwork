import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("Upwork REST job list pages past the limit", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function listJobs(query: string) {
    const res = await fetch(`${mock.url}/exchange/upwork/jobs${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      jobs: Array<{ id: string }>;
      total: number;
      page: number;
    };
  }

  it("reports the full match count and pages past the limit", async () => {
    const all = await listJobs("?limit=50");
    expect(all.total).toBeGreaterThan(2);
    expect(all.jobs).toHaveLength(all.total);

    const first = await listJobs("?limit=2");
    expect(first.page).toBe(1);
    expect(first.total).toBe(all.total);
    expect(first.jobs.map((j) => j.id)).toEqual(all.jobs.slice(0, 2).map((j) => j.id));

    const second = await listJobs("?limit=2&page=2");
    expect(second.page).toBe(2);
    expect(second.total).toBe(all.total);
    expect(second.jobs.map((j) => j.id)).toEqual(all.jobs.slice(2, 4).map((j) => j.id));
  });
});
