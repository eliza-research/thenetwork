import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";
describe("recordReliabilityChange non-finite counts", () => {
  test("a NaN stored count does not poison the next recorded change", () => {
    const out = recordReliabilityChange({ noShows: NaN, completedSinceLastNoShow: NaN, lateCancels4h: Infinity }, "confirmed_no_show");
    expect(out.noShows).toBe(1);
    const clean = recordReliabilityChange({ noShows: 0, completedSinceLastNoShow: NaN }, "clean_attendance");
    expect(clean.completedSinceLastNoShow).toBe(1);
    const late = recordReliabilityChange({ noShows: 0, completedSinceLastNoShow: 0, lateCancels4h: NaN }, "late_cancel_4h");
    expect(late.lateCancels4h).toBe(1);
  });
});
