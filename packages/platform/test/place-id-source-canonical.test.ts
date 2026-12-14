import { describe, expect, test } from "vitest";
import { toPermanentPlaceIdRef } from "../src/venue-provider.ts";

const venue = (source: string, externalPlaceId = "place-1") =>
  ({ id: "v1", source, externalPlaceId }) as never;

describe("toPermanentPlaceIdRef source spellings", () => {
  test("space, hyphen and capital spellings of the Google Places source keep the external id", () => {
    expect(toPermanentPlaceIdRef(venue("Google Places"))).toEqual({ venueId: "v1", googlePlaceId: "place-1" });
    expect(toPermanentPlaceIdRef(venue("google-places"))).toEqual({ venueId: "v1", googlePlaceId: "place-1" });
    expect(toPermanentPlaceIdRef(venue(" GOOGLE_PLACES "))).toEqual({ venueId: "v1", googlePlaceId: "place-1" });
    expect(toPermanentPlaceIdRef(venue("google_places"))).toEqual({ venueId: "v1", googlePlaceId: "place-1" });
  });

  test("another source does not lend its external id and a direct place id still wins", () => {
    expect(toPermanentPlaceIdRef(venue("yelp"))).toBeUndefined();
    expect(toPermanentPlaceIdRef({ id: "v1", source: "yelp", googlePlaceId: " place-2 ", externalPlaceId: "place-1" } as never))
      .toEqual({ venueId: "v1", googlePlaceId: "place-2" });
  });
});
