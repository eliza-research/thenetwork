import { describe, expect, test } from "vitest";
import { buildVenueReservationDeepLink } from "../src/venue-provider.ts";

describe("buildVenueReservationDeepLink start range", () => {
  test("a start outside the date range builds the link without a date", () => {
    expect(buildVenueReservationDeepLink({ provider: "resy", city: "nyc", slug: "ny/lilia", startMs: 1e20, partySize: 2 }))
      .toEqual({ provider: "resy", url: "https://resy.com/cities/ny/lilia?seats=2" });
    expect(buildVenueReservationDeepLink({ provider: "opentable", slug: "nopa-san-francisco", startMs: -1e20, partySize: 4 }))
      .toEqual({ provider: "opentable", url: "https://www.opentable.com/r/nopa-san-francisco?covers=4" });
  });

  test("an ordinary start still sets the date on both providers", () => {
    const startMs = Date.UTC(2026, 10, 21, 0, 0);
    expect(buildVenueReservationDeepLink({ provider: "resy", city: "nyc", slug: "ny/lilia", startMs, partySize: 2 })?.url)
      .toContain("date=2026-11-20");
    expect(buildVenueReservationDeepLink({ provider: "opentable", city: "nyc", slug: "nopa-san-francisco", startMs, partySize: 4 })?.url)
      .toContain("dateTime=2026-11-20T19%3A00");
  });
});
