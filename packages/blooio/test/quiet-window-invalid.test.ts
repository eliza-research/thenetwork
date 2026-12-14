import { describe, expect, test } from "vitest";
import { isQuietAt } from "../src/quiet-hours.ts";

const NY = "America/New_York";
const AT_3AM = Date.UTC(2026, 0, 5, 8, 0);
const AT_NOON = Date.UTC(2026, 0, 5, 17, 0);

describe("quiet window validity", () => {
  test("a non-finite or out-of-range window uses the default hours", () => {
    for (const w of [{ startHour: 21, endHour: NaN }, { startHour: NaN, endHour: 9 }, { startHour: 25, endHour: -1 }, { startHour: 21, endHour: Infinity }]) {
      expect(isQuietAt(AT_3AM, NY, w)).toBe(true);
      expect(isQuietAt(AT_NOON, NY, w)).toBe(false);
    }
  });
  test("a valid custom window, including half hours, is kept", () => {
    expect(isQuietAt(AT_3AM, NY, { startHour: 22.5, endHour: 6.5 })).toBe(true);
    expect(isQuietAt(AT_NOON, NY, { startHour: 22.5, endHour: 6.5 })).toBe(false);
    expect(isQuietAt(AT_3AM, NY, { startHour: 9, endHour: 9 })).toBe(false);
  });
});
