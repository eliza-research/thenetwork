import { describe, expect, test } from "vitest";
import { buildVenueReservationDeepLink } from "../src/venue-provider.ts";

describe("platform-reservation-city-prototype", () => {
  test("platform-reservation-city-prototype", () => {
    expect(buildVenueReservationDeepLink({ provider: "resy", slug: "constructor/some-venue" } as never)).toBeUndefined();
    expect(buildVenueReservationDeepLink({ provider: "resy", slug: "nyc/some-venue" } as never)?.url).toContain("resy.com/cities/ny/some-venue");
  });
});
