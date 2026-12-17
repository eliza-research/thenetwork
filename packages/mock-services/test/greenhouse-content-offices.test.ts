import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
  startMockServices,
  type MockServicesServer,
} from "../src/index.ts";

type GreenhouseJob = {
  id: number;
  title: string;
  content?: string;
  departments?: Array<{
    id: number;
    name: string;
    parent_id: number | null;
    child_ids: number[];
  }>;
  offices?: Array<{
    id: number;
    name: string;
    location: string;
    parent_id: number | null;
    child_ids: number[];
  }>;
};

describe("greenhouse twin content=true payload", () => {
  let server: MockServicesServer;
  const headers = {
    "content-type": "application/json",
    "x-mock-session": "greenhouse-content",
  };
  const slug = "greenhouse-content-board";

  beforeAll(async () => {
    server = await startMockServices({
      seed: 42,
      startMs: Date.UTC(2026, 10, 18, 15, 0, 0),
    });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf"] }),
    });
    expect(seedRes.status).toBe(200);
    const createRes = await fetch(
      `${server.url}/ats/greenhouse/v1/boards/${slug}/jobs`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Platform Engineer",
          team: "Core Infrastructure",
          location: "New York, NY",
          description: "Build <core> & ship",
        }),
      },
    );
    expect(createRes.status).toBe(201);
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function listJobs(query: string): Promise<GreenhouseJob[]> {
    const res = await fetch(
      `${server.url}/ats/greenhouse/v1/boards/${slug}/jobs${query}`,
      { headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobs: GreenhouseJob[] };
    return body.jobs;
  }

  test("?content=true includes offices, full departments, and entity-escaped content", async () => {
    const jobs = await listJobs("?content=true");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.content).toBe(
      "&lt;p&gt;Build &lt;core&gt; &amp; ship&lt;/p&gt;",
    );
    expect(jobs[0]?.departments).toHaveLength(1);
    expect(jobs[0]?.departments?.[0]).toMatchObject({
      name: "Core Infrastructure",
      parent_id: null,
      child_ids: [],
    });
    expect(typeof jobs[0]?.departments?.[0]?.id).toBe("number");
    expect(jobs[0]?.offices).toHaveLength(1);
    expect(jobs[0]?.offices?.[0]).toMatchObject({
      name: "New York, NY",
      location: "New York, NY",
      parent_id: null,
      child_ids: [],
    });
    expect(typeof jobs[0]?.offices?.[0]?.id).toBe("number");
  });

  test("without content=true the three fields stay absent", async () => {
    const jobs = await listJobs("");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.content).toBeUndefined();
    expect(jobs[0]?.departments).toBeUndefined();
    expect(jobs[0]?.offices).toBeUndefined();
  });
});
