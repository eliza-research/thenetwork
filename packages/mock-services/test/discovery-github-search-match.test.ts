import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("discovery GitHub user search matching", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function search(q: string): Promise<{ total_count: number; items: Array<{ login: string }> }> {
    const mock = await startMockServices({ seed: 101 });
    servers.push(mock);
    const res = await fetch(`${mock.url}/discovery/github/search/users?q=${encodeURIComponent(q)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as { total_count: number; items: Array<{ login: string }> };
  }

  it("requires every query term to match, so a location qualifier excludes other cities", async () => {
    const body = await search('react location:"New York"');
    expect(body.items.map((u) => u.login)).toEqual(["maya_ts_nyc"]);
    expect(body.total_count).toBe(1);
  });

  it("returns no users when nothing matches instead of the whole seeded directory", async () => {
    const body = await search("zzzznotaskill");
    expect(body.items).toEqual([]);
    expect(body.total_count).toBe(0);
  });
});
