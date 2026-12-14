import { describe, expect, it } from "vitest";
import { isQuietAt, nextAllowedAt } from "../src/quiet-hours.ts";

const noonUtc = Date.UTC(2026, 0, 5, 17, 0); // 12:00 in New York
describe("quiet hours window", () => {
  it("reads the default window", () => {
    expect(isQuietAt(noonUtc, "America/New_York")).toBe(false);
    expect(nextAllowedAt(noonUtc, "America/New_York")).toBe(noonUtc);
  });
  it("refuses a non-finite time or an out-of-range window hour", () => {
    expect(() => isQuietAt(NaN, "America/New_York")).toThrow(RangeError);
    expect(() => nextAllowedAt(Infinity, "America/New_York")).toThrow(RangeError);
    expect(() => isQuietAt(noonUtc, "America/New_York", { startHour: 24, endHour: 9 })).toThrow(RangeError);
    expect(() => isQuietAt(noonUtc, "America/New_York", { startHour: 21, endHour: -1 })).toThrow(RangeError);
    expect(() => isQuietAt(noonUtc, "America/New_York", { startHour: 21.5, endHour: 9 })).toThrow(RangeError);
  });
});
