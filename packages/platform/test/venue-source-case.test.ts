import { describe, expect, test } from "vitest";
import { hasFirstPartyVenueMetadata } from "../src/venue-store.ts";

const venue = (source: string | undefined, id: string) => ({ source, id }) as never;

describe("hasFirstPartyVenueMetadata source spellings", () => {
  test("capitalised and separated provider sources are not first-party", () => {
    expect(hasFirstPartyVenueMetadata(venue("Google Places", "v1"))).toBe(false);
    expect(hasFirstPartyVenueMetadata(venue("PLACES-API", "v1"))).toBe(false);
    expect(hasFirstPartyVenueMetadata(venue(" Listing ", "YELP-123"))).toBe(false);
    expect(hasFirstPartyVenueMetadata(venue("google_places", "v1"))).toBe(false);
  });

  test("first-party and ordinary listing venues keep their reading", () => {
    expect(hasFirstPartyVenueMetadata(venue("listing", "venue-1"))).toBe(true);
    expect(hasFirstPartyVenueMetadata(venue("first_party", "yelp-1"))).toBe(true);
    expect(hasFirstPartyVenueMetadata(venue(undefined, "venue-1"))).toBe(true);
  });
});
