import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-clean-missing-count", () => {
  test("net-reliability-clean-missing-count", () => {
    expect(recordReliabilityChange({ noShows: 0 } as never, "clean_attendance").completedSinceLastNoShow).toBe(1);
    expect(recordReliabilityChange({ noShows: 0, completedSinceLastNoShow: 2 }, "clean_attendance").completedSinceLastNoShow).toBe(3);
  });
});
