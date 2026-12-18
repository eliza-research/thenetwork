import { describe, expect, test } from "vitest";
import { lovePrefs } from "../src/appProfile.ts";

const facets = (tags: string[]) => [{ tags }] as never;

describe("lovePrefs malformed numeric tags", () => {
  test("an open-ended, reversed or zero-based age range is omitted", () => {
    expect(lovePrefs(facets(["romance:age:25-"])).ageRange).toBeUndefined();
    expect(lovePrefs(facets(["romance:age:30-25"])).ageRange).toBeUndefined();
    expect(lovePrefs(facets(["romance:age:-30"])).ageRange).toBeUndefined();
    expect(lovePrefs(facets(["romance:age:25-30"])).ageRange).toEqual([25, 30]);
  });

  test("a blank, zero or negative distance is omitted", () => {
    expect(lovePrefs(facets(["love:max_miles:"])).maxMiles).toBeUndefined();
    expect(lovePrefs(facets(["love:max_miles:0"])).maxMiles).toBeUndefined();
    expect(lovePrefs(facets(["love:max_miles:-5"])).maxMiles).toBeUndefined();
    expect(lovePrefs(facets(["love:max_miles:10"])).maxMiles).toBe(10);
  });
});
