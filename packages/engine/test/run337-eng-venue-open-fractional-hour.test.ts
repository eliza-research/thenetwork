import { describe, expect, test } from "vitest";
import { venueOpenForSlot } from "../src/plans.ts";

describe("eng-venue-open-fractional-hour", () => {
  test("eng-venue-open-fractional-hour", () => {
    const venue = { hours: { weekday: [17.5, 23], weekend: [17.5, 23] } } as never;
    const slot = { start: Date.UTC(2026, 11, 14, 22, 45), end: Date.UTC(2026, 11, 14, 23, 45) };
    expect(venueOpenForSlot(venue, slot, 60, "America/New_York")).toBe(true);
    const early = { start: Date.UTC(2026, 11, 14, 22, 15), end: Date.UTC(2026, 11, 14, 23, 15) };
    expect(venueOpenForSlot(venue, early, 60, "America/New_York")).toBe(false);
  });
});
