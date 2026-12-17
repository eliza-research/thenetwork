import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServices } from "../src/index.ts";

// The default seed profile carries institutions in nyc/sf/la/chicago/miami.
describe("OpenAlex sort direction", () => {
  let services: MockServices;

  beforeAll(async () => {
    services = await startMockServices({ seed: 42 });
  });

  afterAll(async () => {
    await services.stop();
  });

  async function openAlex(sort: string) {
    const response = await fetch(
      `${services.baseUrl}/discovery/openalex?per-page=50&sort=${sort}`,
      { headers: { "x-mock-session": "openalex-sort-direction" } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: Array<{
        display_name: string;
        works_count: number;
        cited_by_count: number;
      }>;
    };
    return body.results;
  }
  }

  it("sorts works_count ascending by default and descending with :desc", async () => {
    const ascending = await openAlex("works_count");
    const works = ascending.map((result) => result.works_count);
    expect(works).toEqual([...works].sort((a, b) => a - b));
    expect(works[0]).toBeLessThan(works[works.length - 1]!);

    const descending = await openAlex("works_count:desc");
    const descendingWorks = descending.map((result) => result.works_count);
    expect(descendingWorks).toEqual(
      [...descendingWorks].sort((a, b) => b - a),
    );
    expect(descendingWorks[0]).toBe(works[works.length - 1]);
  });

  it("sorts cited_by_count ascending by default and descending with :desc", async () => {
    const ascending = await openAlex("cited_by_count");
    const cited = ascending.map((result) => result.cited_by_count);
    expect(cited).toEqual([...cited].sort((a, b) => a - b));

    const descending = await openAlex("cited_by_count:desc");
    const descendingCited = descending.map(
      (result) => result.cited_by_count,
    );
    expect(descendingCited).toEqual(
      [...descendingCited].sort((a, b) => b - a),
    );
    expect(descendingCited[0]).toBeGreaterThan(cited[0]!);
  });

  it("sorts display_name in localeCompare order by default", async () => {
    const results = await openAlex("display_name");
    const names = results.map((result) => result.display_name);
    expect(names).toEqual(
      [...names].sort((a, b) => a.localeCompare(b)),
    );
  });
});
