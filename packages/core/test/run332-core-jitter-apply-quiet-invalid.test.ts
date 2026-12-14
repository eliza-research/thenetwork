import { describe, expect, test } from "vitest";
import { applyQuietHoursSpread } from "../src/pacing/jitter.ts";

describe("core-jitter-apply-quiet-invalid", () => {
  test("core-jitter-apply-quiet-invalid", () => {
    expect(() => applyQuietHoursSpread(Number.NaN, "member-1")).toThrow(RangeError); expect(() => applyQuietHoursSpread(Number.POSITIVE_INFINITY, "member-1")).toThrow(RangeError);
    expect(applyQuietHoursSpread(1000000, "member-1", 0)).toBe(1000000); expect(applyQuietHoursSpread(1000000, "member-1")).toBeGreaterThanOrEqual(1000000);
  });
});
