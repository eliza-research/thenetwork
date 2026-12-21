import { describe, expect, test } from "vitest";
import { nextLocalHour } from "../src/time.ts";

describe("nextLocalHour invalid hour", () => {
  const t = Date.UTC(2026, 11, 14, 13, 0); // 08:00 EST in New York
  test("an hour outside [0, 24) is refused", () => {
    expect(() => nextLocalHour(t, "nyc", 24)).toThrow(RangeError);
    expect(() => nextLocalHour(t, "nyc", -1)).toThrow(RangeError);
    expect(() => nextLocalHour(t, "nyc", Number.NaN)).toThrow(RangeError);
    expect(() => nextLocalHour(t, "nyc", Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
  test("ordinary and fractional hours are unchanged", () => {
    expect(nextLocalHour(t, "nyc", 9)).toBe(Date.UTC(2026, 11, 14, 14, 0));
    expect(nextLocalHour(t, "nyc", 8.5)).toBe(Date.UTC(2026, 11, 14, 13, 30));
    expect(nextLocalHour(t, "nyc", 7)).toBe(Date.UTC(2026, 11, 15, 12, 0));
  });
});
