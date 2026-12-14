import { describe, expect, test } from "vitest";
import { buildVenueReservationDeepLink } from "../src/venue-provider.ts";

describe("platform-deeplink-prototype-city", () => {
  test("platform-deeplink-prototype-city", () => {
    expect(buildVenueReservationDeepLink({ provider: "resy", slug: "toString/venue-one" })).toBeUndefined();
    expect(buildVenueReservationDeepLink({ provider: "resy", slug: "nyc/venue-one" })?.url).toContain("resy.com/cities/ny/venue-one");
  });
});
