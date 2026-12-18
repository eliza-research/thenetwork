import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("recordReliabilityChange counts", () => {
  test("a corrupt stored count does not carry into the next record", () => {
    expect(recordReliabilityChange(
      { noShows: Number.NaN, completedSinceLastNoShow: Number.NaN },
      "confirmed_no_show",
    ).noShows).toBe(1);
    expect(recordReliabilityChange(
      { noShows: 0, completedSinceLastNoShow: Number.NaN },
      "clean_attendance",
    ).completedSinceLastNoShow).toBe(1);
    expect(recordReliabilityChange(
      { noShows: 0, completedSinceLastNoShow: 3, lateCancels4h: Number.POSITIVE_INFINITY },
      "late_cancel_4h",
    ).lateCancels4h).toBe(1);
  });

  test("fractional and negative counts round like the strike maths reads them", () => {
    expect(recordReliabilityChange(
      { noShows: 0, completedSinceLastNoShow: 0, lateArrivals: 1.6 },
      "late_arrival",
    ).lateArrivals).toBe(3);
    expect(recordReliabilityChange(
      { noShows: -2, completedSinceLastNoShow: 0 },
      "confirmed_no_show",
    ).noShows).toBe(1);
    expect(recordReliabilityChange(
      { noShows: 1, completedSinceLastNoShow: 2 },
      "clean_attendance",
    ).completedSinceLastNoShow).toBe(3);
  });
});
