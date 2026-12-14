import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("network-reliability-nan-counts", () => {
  test("network-reliability-nan-counts", () => {
    const s = recordReliabilityChange({ noShows: NaN, completedSinceLastNoShow: NaN } as never, "clean_attendance");
    expect(s.noShows).toBe(0);
    expect(s.completedSinceLastNoShow).toBe(1);
    expect(recordReliabilityChange({ noShows: 1, completedSinceLastNoShow: 2 } as never, "clean_attendance").completedSinceLastNoShow).toBe(3);
  });
});
