import { describe, expect, test } from "vitest";
import { venueProviderIds } from "../src/venue-store.ts";

describe("plat-venue-provider-source-spelling", () => {
  test("plat-venue-provider-source-spelling", () => {
    expect(venueProviderIds({ source: " Google_Places ", externalPlaceId: "g1" } as never)).toEqual({ googlePlaceId: "g1", yelpId: undefined });
    expect(venueProviderIds({ source: "LISTING", externalPlaceId: "y1" } as never)).toEqual({ googlePlaceId: undefined, yelpId: "y1" });
    expect(venueProviderIds({ source: "curated", externalPlaceId: "x1" } as never)).toEqual({ googlePlaceId: undefined, yelpId: undefined });
    expect(venueProviderIds({ source: 42, externalPlaceId: "g1" } as never)).toEqual({ googlePlaceId: undefined, yelpId: undefined });
  });
});
