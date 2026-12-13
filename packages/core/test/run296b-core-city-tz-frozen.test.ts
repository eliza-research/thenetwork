import { describe, expect, test } from "vitest";
import { CITY_TZ, resetCityTimezones, timeZoneOf } from "../src/time.ts";

describe("built-in city time zones are frozen", () => {
  test("rewriting the export does not shift a built-in city zone, even after reset", () => {
    expect(Object.isFrozen(CITY_TZ)).toBe(true);
    expect(() => { (CITY_TZ as Record<string, string>).sf = "Pacific/Kiritimati"; }).toThrow();
    resetCityTimezones();
    expect(CITY_TZ.sf).toBe("America/Los_Angeles");
    expect(timeZoneOf("sf")).toBe("America/Los_Angeles");
  });
});
