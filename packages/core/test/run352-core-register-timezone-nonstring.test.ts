import { describe, expect, test } from "vitest";
import { registerCityTimezone, cityTimezone, resetCityTimezones } from "../src/time.ts";

describe("core-register-timezone-nonstring", () => {
  test("core-register-timezone-nonstring", () => {
    { expect(() => registerCityTimezone(null as never, "UTC")).not.toThrow(); expect(() => registerCityTimezone("testville", undefined as never)).not.toThrow(); expect(cityTimezone("testville")).toBeUndefined(); }
    { registerCityTimezone("Testville", "America/Denver"); expect(cityTimezone("testville")).toBe("America/Denver"); resetCityTimezones(); }
  });
});
