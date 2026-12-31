import { describe, expect, test } from "vitest";
import { isQuietAt, nextAllowedAt } from "../src/quiet-hours.ts";

const AT_22_UTC = Date.UTC(2026, 0, 5, 22, 0);
const AT_12_UTC = Date.UTC(2026, 0, 5, 12, 0);

describe("quiet hours with an invalid window", () => {
  test("NaN or out-of-day bounds read as the default 21:00-09:00 window", () => {
    expect(isQuietAt(AT_22_UTC, "UTC", { startHour: NaN, endHour: NaN })).toBe(true);
    expect(isQuietAt(AT_22_UTC, "UTC", { startHour: 25, endHour: 9 })).toBe(true);
    expect(isQuietAt(AT_12_UTC, "UTC", { startHour: NaN, endHour: NaN })).toBe(false);
  });

  test("the next allowed instant is finite and at the default end", () => {
    expect(nextAllowedAt(AT_22_UTC, "UTC", { startHour: 21, endHour: NaN })).toBe(Date.UTC(2026, 0, 6, 9, 0));
  });

  test("a stated valid window is unchanged", () => {
    expect(isQuietAt(AT_22_UTC, "UTC", { startHour: 23, endHour: 7 })).toBe(false);
    expect(isQuietAt(AT_22_UTC, "UTC", { startHour: 21, endHour: 9 })).toBe(true);
  });
});
