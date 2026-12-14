import { describe, expect, test } from "vitest";
import { CITY_TZ, resolveTimeZone } from "../src/quiet-hours.ts";

describe("blooio-city-tz-freeze", () => {
  test("blooio-city-tz-freeze", () => {
    expect(() => { (CITY_TZ as Record<string, string>).miami = "Asia/Tokyo"; }).toThrow(); expect(CITY_TZ.miami).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "miami")).toBe("America/New_York"); expect(Object.isFrozen(CITY_TZ)).toBe(true);
  });
});
