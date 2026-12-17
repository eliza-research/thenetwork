import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startMockServices, type MockServicesServer } from "../src/index.ts";

interface StudyList {
  readonly studies: ReadonlyArray<{
    readonly protocolSection: {
      readonly identificationModule: { readonly nctId: string };
    };
  }>;
  readonly totalCount?: number;
}

async function listStudies(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<StudyList> {
  const response = await fetch(`${server.url}/discovery/clinicaltrials${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as StudyList;
}

function nctIds(list: StudyList): string[] {
  return list.studies.map((study) => study.protocolSection.identificationModule.nctId);
}

describe("ClinicalTrials filter.ids", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42 });
  });

  afterAll(async () => {
    await server.close();
  });

  it("returns only the requested studies", async () => {
    const session = `clinicaltrials-filter-ids-${Date.now()}`;
    const catalog = await listStudies(server, session, "?countTotal=true&pageSize=2");
    const [first, second] = nctIds(catalog);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();

    const single = await listStudies(
      server,
      session,
      `?countTotal=true&filter.ids=${first}`,
    );
    expect(nctIds(single)).toEqual([first]);
    expect(single.totalCount).toBe(1);

    const pair = await listStudies(
      server,
      session,
      `?countTotal=true&filter.ids=${first},${second}`,
    );
    expect(nctIds(pair).sort()).toEqual([first, second].sort());
    expect(pair.totalCount).toBe(2);

    const unknown = await listStudies(
      server,
      session,
      "?countTotal=true&filter.ids=NCT00000000",
    );
    expect(unknown.studies).toEqual([]);
    expect(unknown.totalCount).toBe(0);
  });
});
