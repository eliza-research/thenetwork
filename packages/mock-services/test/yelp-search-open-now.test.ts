import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type YelpSearchPayload = { businesses: Array<{ id: string; is_closed: boolean }>; total: number };

async function searchYelp(server: MockServicesServer, session: string, query: string): Promise<YelpSearchPayload> {
  const res = await fetch(`${server.url}/venues/yelp/v3/businesses/search${query}`, { headers: { "x-mock-session": session } });
  expect(res.status).toBe(200);
  return (await res.json()) as YelpSearchPayload;
}

describe("yelp twin businesses search open_now", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("open_now=true excludes temporarily and permanently closed businesses", async () => {
    const session = "yelp-search-open-now";
    const all = await searchYelp(server, session, "?limit=50");
    const allIds = all.businesses.map((b) => b.id);
    expect(allIds).toContain("yelp_nyc_temp_closed_cafe");
    expect(allIds).toContain("yelp_nyc_perm_closed_diner");

    const open = await searchYelp(server, session, "?limit=50&open_now=true");
    const openIds = open.businesses.map((b) => b.id);
    expect(openIds).not.toContain("yelp_nyc_temp_closed_cafe");
    expect(openIds).not.toContain("yelp_nyc_perm_closed_diner");
    expect(openIds).toContain("yelp_nyc_bleecker_roasters");
    expect(open.businesses.every((b) => !b.is_closed)).toBe(true);
    expect(open.total).toBeLessThan(all.total);

    const closedTerm = await searchYelp(server, session, "?term=Bedford&open_now=true");
    expect(closedTerm.businesses).toHaveLength(0);
    expect(closedTerm.total).toBe(0);

    const explicitFalse = await searchYelp(server, session, "?limit=50&open_now=false");
    expect(explicitFalse.total).toBe(all.total);
    expect(explicitFalse.businesses.map((b) => b.id)).toEqual(allIds);
  });
});
