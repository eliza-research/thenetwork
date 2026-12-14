import { describe, expect, test } from "vitest";
import { venueProviderIds } from "../src/venue-store.ts";

describe("plat-venue-provider-ids-blank", () => {
  test("plat-venue-provider-ids-blank", () => {
    expect(venueProviderIds({ source: "google_places", googlePlaceId: " ", externalPlaceId: " legacy-google " } as never)).toEqual({ googlePlaceId: "legacy-google", yelpId: undefined });
    expect(venueProviderIds({ source: "listing", yelpId: " yelp-1 ", externalPlaceId: "legacy" } as never)).toEqual({ googlePlaceId: undefined, yelpId: "yelp-1" });
  });
});
