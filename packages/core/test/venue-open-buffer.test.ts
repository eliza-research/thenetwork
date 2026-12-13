import { describe, expect, test } from "vitest";
import { isVenueOpenAt } from "../src/venues.ts";

const venue = { id: "v1", city: "nyc", source: "seed", hours: [{ weekday: 0, openMin: 9 * 60, closeMin: 17 * 60 }] } as never;
const mondayNoon = { year: 2026, month: 12, day: 14, hour: 12, minute: 0, weekday: 0 };
const mondayNight = { year: 2026, month: 12, day: 14, hour: 23, minute: 0, weekday: 0 };

describe("isVenueOpenAt buffer", () => {
  test("closed stays closed whatever the buffer", () => {
    expect(isVenueOpenAt(venue, "America/New_York", 0, -5, mondayNight).open).toBe(false);
    expect(isVenueOpenAt(venue, "America/New_York", 0, Number.NaN, mondayNight).open).toBe(false);
    expect(isVenueOpenAt(venue, "America/New_York", 0, 30, mondayNoon).open).toBe(true);
    expect(isVenueOpenAt(venue, "America/New_York", 0, 600, mondayNoon).open).toBe(false);
  });
});
