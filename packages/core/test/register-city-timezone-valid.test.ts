import { describe, expect, it } from "vitest";
import { cityTimezone, registerCityTimezone, unregisterCityTimezone } from "../src/time.ts";

describe("registerCityTimezone validation", () => {
  it("does not store a zone Intl cannot use", () => {
    registerCityTimezone("run258ville", "Foo/Bar");
    expect(cityTimezone("run258ville")).toBeUndefined();
  });
  it("keeps the previous zone when an invalid update arrives", () => {
    registerCityTimezone("run258ville", "America/Chicago");
    try {
      registerCityTimezone("run258ville", "Not/AZone");
      expect(cityTimezone("run258ville")).toBe("America/Chicago");
    } finally {
      unregisterCityTimezone("run258ville");
    }
  });
});
