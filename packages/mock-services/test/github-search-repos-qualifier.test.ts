import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("discovery GitHub user search repos qualifier", () => {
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
    const res = await fetch(
      `${mock.url}/discovery/github/search/users?q=${encodeURIComponent(q)}&per_page=100`,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { total_count: number; items: Array<{ login: string }> };
  }

  it("filters by the documented repos qualifier instead of ignoring it", async () => {
    const many = await search("location:NYC repos:>50");
    expect(many.items.map((u) => u.login)).toEqual(["nyc_ml_6"]);
    expect(many.total_count).toBe(1);

    const ranged = await search("location:NYC repos:40..45");
    expect(ranged.items.map((u) => u.login)).toEqual(["maya_ts_nyc", "nyc_infra_4"]);
    expect(ranged.total_count).toBe(2);

    const none = await search("location:NYC repos:>9000");
    expect(none.items).toEqual([]);
    expect(none.total_count).toBe(0);
  });
});

