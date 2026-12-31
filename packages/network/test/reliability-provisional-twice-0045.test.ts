import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

const clean = {
  noShows: 0, strikes: 0, completedSinceLastNoShow: 3, completed90d: 3,
  lateCancels4h: 0, lateCancels24h: 0, rescheduleChurn: 0, lateArrivals: 0,
  ghostAfterYes: 0, provisionalNoShow: false,
} as never;

describe("recordReliabilityChange provisional_no_show", () => {
  test("replaying the provisional charge does not charge it again", () => {
    const once = recordReliabilityChange(clean, "provisional_no_show");
    const twice = recordReliabilityChange(once, "provisional_no_show");
    expect(once.provisionalNoShow).toBe(true);
    expect(once.strikes).toBeGreaterThan(0);
    expect(twice).toEqual(once);
  });

  test("confirming after the provisional charge still counts one no-show", () => {
    const once = recordReliabilityChange(clean, "provisional_no_show");
    const confirmed = recordReliabilityChange(once, "confirmed_no_show");
    expect(confirmed.noShows).toBe(1);
    expect(confirmed.strikes).toBe(once.strikes);
    expect(confirmed.provisionalNoShow).toBe(false);
  });
});
