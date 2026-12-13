import { describe, expect, test } from "vitest";
import { CITY_IDS, getCity, resetRegisteredCities } from "../src/cities.ts";

describe("launch city ids are frozen", () => {
  test("removing an id through the export does not break registry reset", () => {
    expect(Object.isFrozen(CITY_IDS)).toBe(true);
    expect(() => { (CITY_IDS as string[]).splice(0, 1); }).toThrow();
    expect([...CITY_IDS]).toEqual(["sf", "nyc", "la", "chicago", "miami"]);
    resetRegisteredCities();
    expect(getCity("sf")).toBeDefined();
    expect(getCity("miami")).toBeDefined();
  });
});
