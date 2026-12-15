import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-confirmed-nan", () => {
  test("net-reliability-confirmed-nan", () => {
    expect(recordReliabilityChange({ noShows: Number.NaN, completedSinceLastNoShow: 0 } as never, "confirmed_no_show").noShows).toBe(1);
    expect(recordReliabilityChange({ completedSinceLastNoShow: Number.NaN } as never, "clean_attendance").completedSinceLastNoShow).toBe(1);
    expect(recordReliabilityChange({ lateCancels4h: Number.NaN, completedSinceLastNoShow: 0 } as never, "late_cancel_4h").lateCancels4h).toBe(1);
    expect(recordReliabilityChange({ noShows: 2, completedSinceLastNoShow: 0 } as never, "confirmed_no_show").noShows).toBe(3);
  });
});
