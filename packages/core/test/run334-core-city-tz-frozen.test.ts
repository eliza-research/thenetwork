import { describe, expect, test } from "vitest";
import { CITY_TZ } from "../src/time.ts";

describe("core-city-tz-frozen", () => {
  test("core-city-tz-frozen", () => {
    expect(Object.isFrozen(CITY_TZ)).toBe(true); expect(CITY_TZ.sf).toBe("America/Los_Angeles");
    expect(() => { (CITY_TZ as Record<string, string>).sf = "UTC"; }).toThrow();
  });
});
