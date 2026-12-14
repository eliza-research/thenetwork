import { expect, test } from "vitest";
import { distanceBucket, zipMiles } from "../src/apps/slop/geo.ts";

test("a ZIP+4 spelling names the same home area as its five-digit zip", () => {
  expect(zipMiles("94103-1234", "94103")).toBe(0);
  expect(zipMiles("94103", "94103-1234")).toBe(0);
  expect(zipMiles(" 94103-1234 ", "10003-9999")).toBe(zipMiles("94103", "10003"));
  expect(distanceBucket(zipMiles("94103-1234", "94103"))).toBe("under 2 mi");
});

test("plain zips and unknown zips keep their distances", () => {
  expect(zipMiles("94103", "94103")).toBe(0);
  expect(zipMiles("94103", "10003")).toBeGreaterThan(2000);
  expect(zipMiles("00000-1234", "94103")).toBe(Infinity);
  expect(zipMiles("94103-123", "94103")).toBe(Infinity);
  expect(zipMiles("9410", "94103")).toBe(Infinity);
});
