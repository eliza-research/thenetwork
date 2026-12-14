import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("discovery OpenAlex author search sort", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function search(sort: string): Promise<Array<{ works_count: number; cited_by_count: number }>> {
    const mock = await startMockServices({ seed: 101 });
    servers.push(mock);
    const res = await fetch(`${mock.url}/discovery/openalex?sort=${encodeURIComponent(sort)}&per-page=10`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ works_count: number; cited_by_count: number }> };
    return body.results;
  }

  it("honors the asc direction instead of always sorting descending", async () => {
    const asc = (await search("works_count:asc")).map((r) => r.works_count);
    const desc = (await search("works_count:desc")).map((r) => r.works_count);
    expect(asc.length).toBeGreaterThan(1);
    expect(asc).toEqual([...asc].sort((a, b) => a - b));
    expect(desc).toEqual([...desc].sort((a, b) => b - a));
    expect(asc[0]!).toBeLessThan(desc[0]!);

    const citedAsc = (await search("cited_by_count:asc")).map((r) => r.cited_by_count);
    expect(citedAsc).toEqual([...citedAsc].sort((a, b) => a - b));
  });
});
