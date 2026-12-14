import { describe, expect, test } from "vitest";
import { YelpFusionProvider } from "../src/venue-provider.ts";

const tierFor = async (price?: string) => {
  const provider = new YelpFusionProvider({
    apiKey: "test-y-key",
    fetchImpl: (async () => new Response(JSON.stringify({
      businesses: [{
        id: "yelp-chi-1", name: "Sawada Coffee",
        coordinates: { latitude: 41.8836, longitude: -87.6486 },
        location: { display_address: ["112 N Green St", "Chicago, IL 60607"] },
        rating: 4.5, review_count: 850, is_closed: false,
        ...(price === undefined ? {} : { price }),
        categories: [{ alias: "coffee", title: "Coffee & Tea" }],
      }],
    }), { status: 200 })) as unknown as typeof fetch,
  });
  const found = await provider.searchVenues(
    { city: "chicago", lat: 41.886, lng: -87.651 }, Date.UTC(2026, 10, 26, 16, 0, 0));
  return found[0]?.priceTier;
};

describe("Yelp price tier", () => {
  test("a price that is not dollar signs takes the missing-price tier", async () => {
    expect(await tierFor("free")).toBe(2);
    expect(await tierFor("$$$$$")).toBe(2);
    expect(await tierFor("$$x")).toBe(2);
    expect(await tierFor("")).toBe(2);
  });

  test("dollar-sign prices and a missing price keep their tiers", async () => {
    expect(await tierFor("$")).toBe(1);
    expect(await tierFor("$$")).toBe(2);
    expect(await tierFor("$$$")).toBe(3);
    expect(await tierFor("$$$$")).toBe(4);
    expect(await tierFor()).toBe(2);
  });
});
