import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("discovery meetup totals", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("reports totalCount/hasNextPage and trims a padded city", async () => {
    const mock = await startMockServices({ seed: 269 });
    servers.push(mock);
    const res = await fetch(`${mock.url}/discovery/meetup?city=${encodeURIComponent(" nyc ")}&limit=2`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { keywordSearch: { edges: unknown[]; totalCount: number; pageInfo: { hasNextPage: boolean } } };
    };
    const search = body.data.keywordSearch;
    expect(search.edges.length).toBeGreaterThan(0);
    expect(search.edges.length).toBeLessThanOrEqual(2);
    expect(search.totalCount).toBeGreaterThanOrEqual(search.edges.length);
    expect(search.pageInfo.hasNextPage).toBe(search.totalCount > search.edges.length);
  });
});
