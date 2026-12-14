import { describe, expect, test } from "vitest";
import { isVenueOpenAt } from "../src/venues.ts";

describe("core-venue-open-negative-buffer", () => {
  test("core-venue-open-negative-buffer", () => {
    const closed = { id: "v1", city: "sf", source: "seed", hours: [] } as never; expect(isVenueOpenAt(closed, "America/Los_Angeles", Date.UTC(2026, 0, 5, 20, 0), -1)).toEqual({ open: false, remainingMinutes: 0 }); expect(isVenueOpenAt(closed, "America/Los_Angeles", Date.UTC(2026, 0, 5, 20, 0), Number.NaN).open).toBe(false);
    const open = { id: "v2", city: "sf", source: "seed", hours: [{ weekday: 1, openMin: 0, closeMin: 1440 }] } as never; const parts = { year: 2026, month: 1, day: 5, hour: 12, minute: 0, weekday: 1 } as never; expect(isVenueOpenAt(open, "America/Los_Angeles", Date.UTC(2026, 0, 5, 20, 0), 90, parts)).toEqual({ open: true, remainingMinutes: 720 });
  });
});
