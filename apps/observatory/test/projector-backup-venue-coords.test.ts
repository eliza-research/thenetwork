import { expect, test } from "vitest";
import { venueCoords } from "../src/projector.ts";

test("backup-venue coordinates are kept only when they are real in-range numbers", () => {
  for (const [lat, lng] of [[null, null], ["", ""], [true, true], ["abc", 0], [91, 0], [0, -181], [Number.NaN, 0]] as const) {
    expect(venueCoords(lat, lng)).toBeUndefined();
  }
  expect(venueCoords(40.7, -74)).toEqual({ lat: 40.7, lng: -74 });
  expect(venueCoords(0, 0)).toEqual({ lat: 0, lng: 0 });
});
