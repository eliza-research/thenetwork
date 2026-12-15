import { describe, expect, it } from "vitest";
import { CITY_TZ, DEFAULT_QUIET, isQuietAt, resolveTimeZone } from "../src/quiet-hours.ts";

describe("quiet-hours shared defaults", () => {
  it("cannot be rewritten through the exports for later callers", () => {
    expect(() => { DEFAULT_QUIET.startHour = 0; }).toThrow();
    expect(() => { CITY_TZ.chicago = "UTC"; }).toThrow();
    expect(DEFAULT_QUIET).toEqual({ startHour: 21, endHour: 9 });
    expect(resolveTimeZone(undefined, "chicago")).toBe("America/Chicago");
    // 03:00 UTC is 22:00 the previous evening in New York: inside 21:00-09:00.
    expect(isQuietAt(Date.UTC(2026, 0, 15, 3, 0), "America/New_York")).toBe(true);
  });
});
