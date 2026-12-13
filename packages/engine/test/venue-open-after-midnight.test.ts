import { describe, expect, test } from "vitest";
import { fromLocal } from "@thenetwork/core";
import { venueOpenForSlot, type Venue } from "../src/plans.ts";

const TZ = "America/New_York";

// Weekday evenings run past midnight (18:00-02:00); weekends are daytime only.
const venue: Venue = {
  id: "venue_test",
  city: "nyc",
  area: "test",
  name: "Test venue",
  activities: [],
  priceTier: 1,
  ageMin: 0,
  hours: { weekday: [18, 2], weekend: [10, 20] },
  public: true,
  source: "curated",
  allAges: true,
  adultPlans: true,
};

const slot = (y: number, mo: number, d: number, h: number) => {
  const start = fromLocal(y, mo, d, h, TZ);
  return { start, end: start + 30 * 60_000 };
};

describe("venueOpenForSlot after-midnight hours", () => {
  test("Saturday 01:00 is inside Friday's 18:00-02:00 slot", () => {
    // 2026-12-12 is a Saturday; the previous (weekday) slot closes 02:00.
    expect(venueOpenForSlot(venue, slot(2026, 12, 12, 1), 30, TZ)).toBe(true);
    // A slot that would run past the 02:00 close does not fit.
    expect(venueOpenForSlot(venue, slot(2026, 12, 12, 1.5), 60, TZ)).toBe(false);
  });

  test("Monday 01:00 is not opened by Sunday's daytime profile", () => {
    // 2026-12-14 is a Monday; Sunday hours are 10:00-20:00, so nothing is
    // still open at 01:00 even though Monday's own slot closes at 02:00.
    expect(venueOpenForSlot(venue, slot(2026, 12, 14, 1), 30, TZ)).toBe(false);
  });

  test("same-day evening and daytime slots still resolve", () => {
    // Friday 23:00 inside the weekday slot; Saturday 11:00 inside weekend hours.
    expect(venueOpenForSlot(venue, slot(2026, 12, 11, 23), 60, TZ)).toBe(true);
    expect(venueOpenForSlot(venue, slot(2026, 12, 12, 11), 60, TZ)).toBe(true);
    expect(venueOpenForSlot(venue, slot(2026, 12, 12, 21), 30, TZ)).toBe(false);
  });
});
