import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

const CENTER = { latitude: 40.6696, longitude: -73.9803 };

function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

describe("venues searchNearby rankPreference", () => {
  let server: MockServicesServer;
  const headers = {
    "content-type": "application/json",
    "x-mock-session": "venues-rank-distance",
    "x-goog-fieldmask": "places.id,places.location",
  };

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    expect(seedRes.status).toBe(200);
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function searchNearby(rankPreference?: string) {
    const res = await fetch(`${server.url}/google/places/v1/places:searchNearby`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...(rankPreference ? { rankPreference } : {}),
        maxResultCount: 20,
        locationRestriction: { circle: { center: CENTER, radius: 10000 } },
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      places: Array<{ id: string; location: { latitude: number; longitude: number } }>;
    };
  }

  test("rankPreference DISTANCE returns places in ascending distance order", async () => {
    const { places } = await searchNearby("DISTANCE");
    expect(places.length).toBeGreaterThan(2);
    expect(places[0]?.id).toBe("gp_nyc_prospect_books");
    const distances = places.map((p) => distanceMeters(CENTER, p.location));
    for (let i = 1; i < distances.length; i++) {
      expect(distances[i]).toBeGreaterThanOrEqual(distances[i - 1]!);
    }
  });

  test("omitted rankPreference keeps the POPULARITY order", async () => {
    const omitted = await searchNearby();
    const popularity = await searchNearby("POPULARITY");
    expect(omitted.places.length).toBeGreaterThan(2);
    expect(omitted.places.map((p) => p.id)).toEqual(popularity.places.map((p) => p.id));
  });
});
