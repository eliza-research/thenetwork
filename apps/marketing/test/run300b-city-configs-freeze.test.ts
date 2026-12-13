import { describe, expect, test } from "vitest";
import { CITY_CONFIGS, SUPPORTED_CITIES } from "../src/cities.ts";

describe("marketing city config freeze", () => {
  test("supported cities, the config record and its entries are frozen", () => {
    expect(Object.isFrozen(SUPPORTED_CITIES)).toBe(true);
    expect(Object.isFrozen(CITY_CONFIGS)).toBe(true);
    expect(Object.isFrozen(CITY_CONFIGS.nyc)).toBe(true);
    expect(() => (SUPPORTED_CITIES as unknown as string[]).push("paris")).toThrow();
    expect(() => (CITY_CONFIGS.nyc as { launchStatus: string }).launchStatus = "active").toThrow();
    expect(SUPPORTED_CITIES[0]).toBe("nyc");
    expect(CITY_CONFIGS.nyc.code).toBe("nyc");
    expect(CITY_CONFIGS.nyc.launchStatus).toBe("active");
  });
});
