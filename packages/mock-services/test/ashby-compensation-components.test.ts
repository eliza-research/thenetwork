import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

describe("ashby compensation components", () => {
  let mock: Awaited<ReturnType<typeof startMockServices>>;
  const headers = { "content-type": "application/json", "x-mock-session": "ashby-compensation" };
  const compensation = "$210k - $250k + equity";

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    const res = await fetch(`${mock.url}/ats/ashby/posting-api/job-board/acme`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Senior Product Engineer", compensation }),
    });
    expect(res.status).toBe(201);
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  test("returns structured compensation when includeCompensation=true", async () => {
    const res = await fetch(`${mock.url}/ats/ashby/posting-api/job-board/acme?includeCompensation=true`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.apiVersion).toBe("1");
    expect(body.jobs).toHaveLength(1);
    const job = body.jobs[0];
    expect(job.compensation.compensationTierSummary).toBe(compensation);
    expect(job.compensation.scrapeableCompensationSalarySummary).toBe("$210K - $250K");
    expect(job.compensation.summaryComponents).toEqual([
      {
        compensationType: "Salary",
        interval: "1 YEAR",
        currencyCode: "USD",
        minValue: 210000,
        maxValue: 250000,
      },
    ]);
    expect(job.compensation.compensationTiers).toHaveLength(1);
    expect(job.compensation.compensationTiers[0].tierSummary).toBe(compensation);
    expect(job.compensation.compensationTiers[0].components[0]).toMatchObject({
      summary: "$210K - $250K",
      compensationType: "Salary",
      interval: "1 YEAR",
      currencyCode: "USD",
      minValue: 210000,
      maxValue: 250000,
    });
  });

  test("omits compensation without includeCompensation", async () => {
    const res = await fetch(`${mock.url}/ats/ashby/posting-api/job-board/acme`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0].compensation).toBeUndefined();
  });
});
