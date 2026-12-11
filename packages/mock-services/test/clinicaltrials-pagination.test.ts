import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type CtPage = {
  studies: Array<{ protocolSection: { identificationModule: { nctId: string } } }>;
  nextPageToken?: string;
};

describe("ClinicalTrials twin pagination", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("pages studies forward with nextPageToken and then stops", async () => {
    const ids: string[] = [];
    const pageSizes: number[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({ pageSize: "3" });
      if (pageToken) qs.set("pageToken", pageToken);
      const res = await fetch(`${mock.url}/discovery/clinicaltrials?${qs}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as CtPage;
      pageSizes.push(body.studies.length);
      ids.push(...body.studies.map((s) => s.protocolSection.identificationModule.nctId));
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    expect(pageToken).toBeUndefined();
    expect(pageSizes).toEqual([3, 3, 3, 1]);
    expect(ids).toEqual(
      Array.from({ length: 10 }, (_, i) => `NCT090000${String(i + 1).padStart(2, "0")}`),
    );
  });

  it("emits no nextPageToken when one page holds every study", async () => {
    const all = (await (await fetch(`${mock.url}/discovery/clinicaltrials?pageSize=50`)).json()) as CtPage;
    expect(all.studies).toHaveLength(10);
    expect(all.nextPageToken).toBeUndefined();
  });

  it("refuses a pageToken it did not issue", async () => {
    const bad = await fetch(`${mock.url}/discovery/clinicaltrials?pageToken=not-a-token`);
    expect(bad.status).toBe(400);
  });
});
