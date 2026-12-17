import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type AshbyJob = {
  id: string;
  compensation?: {
    compensationTierSummary?: string;
    scrapeableCompensationSalarySummary?: string;
    compensationTiers?: Array<{ components?: Array<Record<string, unknown>> }>;
    summaryComponents?: Array<Record<string, unknown>>;
  };
};

describe("ashby job-board twin structured compensation", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "ashby-comp" };

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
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

  async function board(slug: string, includeCompensation: boolean): Promise<{ jobs: AshbyJob[] }> {
    const res = await fetch(
      `${server.url}/ats/ashby/posting-api/job-board/${slug}${includeCompensation ? "?includeCompensation=true" : ""}`,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { jobs: AshbyJob[] };
  }

  test("includeCompensation=true returns structured salary components, not only the tier summary", async () => {
    // Seed job job_nyc_04 (Ramp) posts "$210k - $250k + equity".
    const { jobs } = await board("ramp", true);
    const comp = jobs.find((j) => j.id === "job_nyc_04")?.compensation;
    expect(comp).toBeDefined();
    expect(comp!.compensationTierSummary).toBe("$210k - $250k + equity");
    expect(comp!.scrapeableCompensationSalarySummary).toBe("$210K - $250K");
    const salary = {
      ...(comp!.summaryComponents ?? []).find((c) => c.compensationType === "Salary"),
    };
    expect(salary.interval).toBe("1 YEAR");
    expect(salary.currencyCode).toBe("USD");
    expect(salary.minValue).toBe(210_000);
    expect(salary.maxValue).toBe(250_000);
    const tierComponents = (comp!.compensationTiers ?? []).flatMap((t) => t.components ?? []);
    expect(tierComponents).toEqual(comp!.summaryComponents);
  });

  test("includeCompensation omitted leaves no compensation field at all", async () => {
    const { jobs } = await board("ramp", false);
    expect(jobs.every((j) => j.compensation === undefined)).toBe(true);
  });
});