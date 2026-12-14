import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("network-reliability-clean-nan-completed", () => {
  test("network-reliability-clean-nan-completed", () => {
    expect(recordReliabilityChange({ completedSinceLastNoShow: NaN } as never, "clean_attendance").completedSinceLastNoShow).toBe(1);
    expect(recordReliabilityChange({ completedSinceLastNoShow: 2 } as never, "clean_attendance").completedSinceLastNoShow).toBe(3);
  });
});
