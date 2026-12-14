import { describe, expect, test } from "vitest";
import { isQuietAt } from "../src/quiet-hours.ts";

describe("blooio-quiet-window-invalid-hours", () => {
  test("blooio-quiet-window-invalid-hours", () => {
    expect(() => isQuietAt(Date.UTC(2026, 0, 1, 3), "UTC", { startHour: Number.NaN, endHour: 9 })).toThrow(RangeError); expect(() => isQuietAt(Date.UTC(2026, 0, 1, 3), "UTC", { startHour: 21, endHour: 25 })).toThrow(RangeError);
    expect(isQuietAt(Date.UTC(2026, 0, 1, 3), "UTC", { startHour: 21, endHour: 9 })).toBe(true); expect(isQuietAt(Date.UTC(2026, 0, 1, 12), "UTC", { startHour: 21, endHour: 9 })).toBe(false);
  });
});
