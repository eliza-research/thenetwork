import { describe, expect, test } from "vitest";
import { YelpFusionProvider } from "../src/venue-provider.ts";

const provider = (open: unknown[]) => new YelpFusionProvider({
  apiKey: "test-key",
  fetchImpl: (async () => new Response(JSON.stringify({
    businesses: [{
      id: "cafe-1", name: "Cafe One", is_closed: false,
      categories: [{ alias: "coffee", title: "Coffee" }],
      coordinates: { latitude: 40.73, longitude: -73.99 },
      location: { display_address: ["1 Main St"] }, price: "$", rating: 4.5,
      hours: [{ open }],
    }],
  }), { status: 200, headers: { "content-type": "application/json" } })) as never,
});
const search = (open: unknown[]) => provider(open).searchVenues({ city: "nyc", lat: 40.73, lng: -73.99 }, 1_700_000_000_000);

describe("Yelp opening hours bounds", () => {
  test("impossible clock times are dropped", async () => {
    const venues = await search([
      { day: 1, start: "2460", end: "2500" },
      { day: 2, start: "0960", end: "1700" },
      { day: 3, start: "0900", end: "1761" },
    ]);
    expect(venues[0]?.hours).toEqual([]);
  });
  test("valid and midnight-closing hours are kept", async () => {
    const venues = await search([
      { day: 1, start: "0900", end: "1700" },
      { day: 2, start: "1800", end: "2400" },
      { day: 3, start: "1800", end: "0200", is_overnight: true },
    ]);
    expect(venues[0]?.hours).toEqual([
      { weekday: 1, openMin: 540, closeMin: 1020 },
      { weekday: 2, openMin: 1080, closeMin: 1440 },
      { weekday: 3, openMin: 1080, closeMin: 1560 },
    ]);
  });
});
