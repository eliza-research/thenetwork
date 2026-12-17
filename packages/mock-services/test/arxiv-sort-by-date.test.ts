import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServices } from "../src/index.ts";

describe("arXiv sortBy and sortOrder", () => {
  let services: MockServices;

  beforeAll(async () => {
    services = await startMockServices({ seed: 42 });
  });

  afterAll(async () => {
    await services.stop();
  });

  async function publishedDates(sortOrder: string) {
    const response = await fetch(
      `${services.baseUrl}/discovery/arxiv?search_query=cs.AI&max_results=5&sortBy=submittedDate&sortOrder=${sortOrder}`,
      { headers: { "x-mock-session": "arxiv-sort-by-date" } },
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    return [...body.matchAll(/<published>([^<]+)<\/published>/g)].map(
      (match) => match[1]!,
    );
  }

  it("returns the five oldest entries first for sortOrder=ascending", async () => {
    const dates = await publishedDates("ascending");
    expect(dates).toHaveLength(5);
    expect(new Set(dates).size).toBe(5);
    expect(dates).toEqual([...dates].sort());
  });

  it("returns the five newest entries first for sortOrder=descending", async () => {
    const dates = await publishedDates("descending");
    expect(dates).toHaveLength(5);
    expect(new Set(dates).size).toBe(5);
    expect(dates).toEqual([...dates].sort().reverse());
  });
});
