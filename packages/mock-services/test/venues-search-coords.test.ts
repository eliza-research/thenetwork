import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("venue search coordinate handling", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "venues-coords" };
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });
  afterAll(async () => { await server?.stop(true); });

  async function yelpCount(query: string): Promise<number> {
    const res = await fetch(`${server.url}/venues/yelp/v3/businesses/search?${query}`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { businesses: unknown[] };
    return body.businesses.length;
  }

  test("empty Yelp coords are absent, not (0,0)", async () => {
    expect(await yelpCount("latitude=&longitude=")).toBeGreaterThan(0);
  });
  test("out-of-range or partial Yelp coords match nothing", async () => {
    expect(await yelpCount("latitude=999&longitude=999")).toBe(0);
    expect(await yelpCount("latitude=40.7")).toBe(0);
  });
  test("a Google search centred out of range matches nothing", async () => {
    const res = await fetch(`${server.url}/google/places/v1/places:searchNearby`, {
      method: "POST", headers,
      body: JSON.stringify({ locationRestriction: { circle: { center: { latitude: 999, longitude: 999 }, radius: 10000 } } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { places: unknown[] };
    expect(body.places).toEqual([]);
  });
});
