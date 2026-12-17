import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type PlacesPayload = {
  places: Array<{ id: string; location: { latitude: number; longitude: number } }>;
};

const CENTER = { latitude: 40.6696, longitude: -73.9803 };

function distanceMeters(lat: number, lng: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const a = Math.sin(toRad(lat - CENTER.latitude) / 2) ** 2
    + Math.cos(toRad(CENTER.latitude)) * Math.cos(toRad(lat)) * Math.sin(toRad(lng - CENTER.longitude) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

describe("google places twin searchNearby rankPreference", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("DISTANCE ranks nearest first before maxResultCount cuts the list", async () => {
    const session = "venues-search-nearby-rank";
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);

    const search = async (maxResultCount: number): Promise<PlacesPayload> => {
      const res = await fetch(`${server.url}/google/places/v1/places:searchNearby`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-mock-session": session },
        body: JSON.stringify({
          locationRestriction: { circle: { center: CENTER, radius: 10_000 } },
          maxResultCount,
          rankPreference: "DISTANCE",
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as PlacesPayload;
    };

    const nearest = await search(1);
    expect(nearest.places.map((p) => p.id)).toEqual(["gp_nyc_prospect_books"]);

    const page = await search(3);
    expect(page.places).toHaveLength(3);
    expect(page.places[0]?.id).toBe("gp_nyc_prospect_books");
    const distances = page.places.map((p) => distanceMeters(p.location.latitude, p.location.longitude));
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
  });
});
