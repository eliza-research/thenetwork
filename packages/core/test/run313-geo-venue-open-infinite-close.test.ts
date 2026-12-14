import { describe, expect, test } from "vitest";
import { isVenueOpenAt } from "../src/venues.ts";

describe("geo-venue-open-infinite-close", () => {
  test("geo-venue-open-infinite-close", () => {
    const venue = { id: "v1", city: "sf", source: "curated", hours: [{ weekday: 0, openMin: 0, closeMin: Infinity }] } as never;
    const parts = { year: 2026, month: 1, day: 5, hour: 10, minute: 0, weekday: 0 };
    expect(isVenueOpenAt(venue, "America/Los_Angeles", 0, 0, parts)).toEqual({ open: false, remainingMinutes: 0 });
  });
});
