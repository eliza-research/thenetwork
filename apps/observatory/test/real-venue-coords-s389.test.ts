import { describe, expect, test } from "vitest";
import { venueCoords } from "../src/sources/real.ts";

describe("database venue coordinates", () => {
  test("non-finite or off-Earth coordinates are no venue", () => {
    expect(venueCoords({ lat: "north", lon: -73.9 })).toBeUndefined();
    expect(venueCoords({ lat: 999, lon: -73.9 })).toBeUndefined();
    expect(venueCoords({ lat: 40.7, lon: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(venueCoords(undefined)).toBeUndefined();
  });
  test("recorded coordinates still read as themselves", () => {
    expect(venueCoords({ lat: "40.7", lon: -73.9 })).toEqual({ lat: 40.7, lng: -73.9 });
    expect(venueCoords({ lat: 0, lng: 0 })).toEqual({ lat: 0, lng: 0 });
  });
});
