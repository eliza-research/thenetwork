import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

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
    const logins = body.items.map((u) => u.login);
    expect(logins).toContain("maya_ts_nyc");
    expect(logins.every((l) => l.includes("nyc"))).toBe(true);
    expect(body.total_count).toBe(logins.length);
  });

  it("returns no users when nothing matches instead of the whole seeded directory", async () => {
    const body = await search("zzzznotaskill");
    expect(body.items).toEqual([]);
    expect(body.total_count).toBe(0);
  });

  it("evaluates followers qualifiers and drops qualifiers the twin does not model", async () => {
    const city = await search("location:NYC followers:>25 type:user is:hireable");
    const cityLogins = city.items.map((u) => u.login);
    expect(cityLogins).toContain("maya_ts_nyc");
    expect(cityLogins).toContain("devon_rust_nyc");
    expect(cityLogins.every((l) => l.includes("nyc"))).toBe(true);
    expect(city.total_count).toBe(cityLogins.length);

    const popular = await search("location:NYC followers:>400");
    expect(popular.items.map((u) => u.login)).toEqual(["maya_ts_nyc"]);
    expect(popular.total_count).toBe(1);

    // GitHub range form: maya_ts_nyc has 520 followers, devon_rust_nyc 390.
    const ranged = await search("location:NYC followers:500..600");
    expect(ranged.items.map((u) => u.login)).toEqual(["maya_ts_nyc"]);
    expect(ranged.total_count).toBe(1);

    const emptyRange = await search("location:NYC followers:600..700");
    expect(emptyRange.items).toEqual([]);
    expect(emptyRange.total_count).toBe(0);
  });
});
