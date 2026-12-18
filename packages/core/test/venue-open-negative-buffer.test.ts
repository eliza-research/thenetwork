import { describe, expect, test } from "vitest";
import type { VenueRecord } from "../src/types.ts";
import { isVenueOpenAt } from "../src/venues.ts";

// Monday (weekday 0) 18:00 local, passed as parts so no timezone math is involved.
const mondayEvening = { year: 2026, month: 11, day: 30, hour: 18, minute: 0, weekday: 0 };

function venueWithHours(hours: VenueRecord["hours"]): VenueRecord {
  return {
    id: "venue-1",
    city: "nyc",
    source: "seed",
    hours,
  } as unknown as VenueRecord;
}

describe("isVenueOpenAt with a negative buffer", () => {
  test("a venue with no slot covering the start is closed even when the buffer is negative", () => {
    const closed = venueWithHours([{ weekday: 0, openMin: 9 * 60, closeMin: 17 * 60 }]);
    expect(isVenueOpenAt(closed, "America/New_York", 0, -5, mondayEvening)).toEqual({
      open: false,
      remainingMinutes: 0,
    });

    const noHours = venueWithHours([]);
    expect(isVenueOpenAt(noHours, "America/New_York", 0, -1, mondayEvening)).toEqual({
      open: false,
      remainingMinutes: 0,
    });
  });

  test("a venue covering the start is still open with a negative or zero buffer", () => {
    const open = venueWithHours([{ weekday: 0, openMin: 17 * 60, closeMin: 23 * 60 }]);
    expect(isVenueOpenAt(open, "America/New_York", 0, -5, mondayEvening)).toEqual({
      open: true,
      remainingMinutes: 300,
    });
    expect(isVenueOpenAt(open, "America/New_York", 0, 0, mondayEvening)).toEqual({
      open: true,
      remainingMinutes: 300,
    });
  });

  test("the buffer still gates an open venue that closes too soon", () => {
    const closingSoon = venueWithHours([{ weekday: 0, openMin: 17 * 60, closeMin: 18 * 60 + 30 }]);
    expect(isVenueOpenAt(closingSoon, "America/New_York", 0, 90, mondayEvening)).toEqual({
      open: false,
      remainingMinutes: 30,
    });
    expect(isVenueOpenAt(closingSoon, "America/New_York", 0, 30, mondayEvening)).toEqual({
      open: true,
      remainingMinutes: 30,
    });
  });
});
