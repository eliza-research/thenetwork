import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type ClinicalTrialsPayload = {
  totalCount?: number;
  studies: Array<{
    protocolSection: { statusModule: { overallStatus: string } };
  }>;
  nextPageToken?: string;
};

async function searchStudies(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<ClinicalTrialsPayload> {
  const res = await fetch(`${server.url}/discovery/clinicaltrials${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as ClinicalTrialsPayload;
}

describe("clinicaltrials twin filter.overallStatus", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("honors the documented overallStatus filter", async () => {
    const session = "clinicaltrials-overall-status";
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);

    const unfiltered = await searchStudies(server, session, "?pageSize=50&countTotal=true");
    expect(unfiltered.studies.length).toBeGreaterThan(0);
    expect(unfiltered.totalCount).toBe(unfiltered.studies.length);
    expect(
      unfiltered.studies.every(
        (s) => s.protocolSection.statusModule.overallStatus === "RECRUITING",
      ),
    ).toBe(true);

    const recruiting = await searchStudies(
      server,
      session,
      "?pageSize=50&countTotal=true&filter.overallStatus=RECRUITING",
    );
    expect(recruiting.totalCount).toBe(unfiltered.totalCount);
    expect(recruiting.studies).toHaveLength(unfiltered.studies.length);

    const completed = await searchStudies(
      server,
      session,
      "?pageSize=50&countTotal=true&filter.overallStatus=COMPLETED",
    );
    expect(completed.studies).toHaveLength(0);
    expect(completed.totalCount).toBe(0);
    expect(completed.nextPageToken).toBeUndefined();

    const mixed = await searchStudies(
      server,
      session,
      "?pageSize=50&countTotal=true&filter.overallStatus=COMPLETED|RECRUITING",
    );
    expect(mixed.totalCount).toBe(unfiltered.totalCount);
    expect(
      mixed.studies.every(
        (s) => s.protocolSection.statusModule.overallStatus === "RECRUITING",
      ),
    ).toBe(true);
  });
});
