import { describe, expect, test } from "vitest";
import { CITY_IDS } from "../src/cities.ts";

describe("core-city-ids-frozen", () => {
  test("core-city-ids-frozen", () => {
    expect(Object.isFrozen(CITY_IDS)).toBe(true);
    expect(CITY_IDS).toContain("nyc"); expect(CITY_IDS).toHaveLength(5);
  });
});
