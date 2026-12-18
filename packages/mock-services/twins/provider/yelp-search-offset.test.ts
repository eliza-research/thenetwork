import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

type YelpSearchPayload = {
  businesses: Array<{ id: string }>;
  total: number;
  region: { center: { latitude: number; longitude: number } };
};

async function searchYelp(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<YelpSearchPayload> {
  const res = await fetch(`${server.url}/venues/yelp/v3/businesses/search${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as YelpSearchPayload;
}

describe("yelp twin businesses search paging", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("total is the full match count and offset pages past the first page", async () => {
    const session = "yelp-search-offset";
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);

    const first = await searchYelp(server, session, "?limit=2");
    expect(first.businesses).toHaveLength(2);
    expect(first.total).toBeGreaterThan(2);

    const second = await searchYelp(server, session, "?limit=2&offset=2");
    expect(second.businesses).toHaveLength(2);
    expect(second.total).toBe(first.total);
    const firstIds = new Set(first.businesses.map((b) => b.id));
    expect(second.businesses.every((b) => !firstIds.has(b.id))).toBe(true);

    const seen = new Set<string>();
    let offset = 0;
    for (;;) {
      const page = await searchYelp(server, session, `?limit=2&offset=${offset}`);
      expect(page.total).toBe(first.total);
      if (page.businesses.length === 0) break;
      for (const b of page.businesses) {
        expect(seen.has(b.id)).toBe(false);
        seen.add(b.id);
      }
      offset += 2;
      expect(offset).toBeLessThan(500);
    }
    expect(seen.size).toBe(first.total);

    const pastEnd = await searchYelp(server, session, "?limit=2&offset=100000");
    expect(pastEnd.businesses).toHaveLength(0);
    expect(pastEnd.total).toBe(first.total);
  });
});
