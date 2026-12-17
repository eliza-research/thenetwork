import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type YelpSearchPayload = {
  businesses: Array<{ id: string; price?: string }>;
  total: number;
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

describe("yelp twin businesses search price filter", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("price levels filter results like the real Yelp Fusion API", async () => {
    const session = "yelp-search-price-filter";
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);

    const all = await searchYelp(server, session, "?limit=50");
    expect(all.total).toBeGreaterThan(0);
    expect(new Set(all.businesses.map((b) => b.price)).size).toBeGreaterThan(1);

    const cheap = await searchYelp(server, session, "?limit=50&price=1");
    expect(cheap.total).toBeGreaterThan(0);
    expect(cheap.total).toBeLessThan(all.total);
    expect(cheap.businesses.every((b) => b.price === "$")).toBe(true);

    const midAndUp = await searchYelp(server, session, "?limit=50&price=2,3");
    expect(midAndUp.total).toBeGreaterThan(0);
    expect(midAndUp.businesses.every((b) => b.price === "$$" || b.price === "$$$")).toBe(true);
    expect(cheap.total + midAndUp.total).toBe(all.total);

    const priciest = await searchYelp(server, session, "?limit=50&price=4");
    expect(priciest.total).toBe(0);
    expect(priciest.businesses).toHaveLength(0);
  });
});
