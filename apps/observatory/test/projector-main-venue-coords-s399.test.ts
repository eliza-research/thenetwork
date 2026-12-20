import { describe, expect, test } from "vitest";
import { mainVenueCoords } from "../src/projector.ts";

describe("main venue coordinates", () => {
  test("only real in-range numbers are kept", () => {
    for (const [lat, lng] of [[Number.NaN, 0], [0, Number.POSITIVE_INFINITY], [91, 0], [0, -181], ["40.7", -74], [null, null]] as const) {
      expect(mainVenueCoords(lat, lng)).toBeUndefined();
    }
    expect(mainVenueCoords(40.7, -74)).toEqual({ lat: 40.7, lng: -74 });
    expect(mainVenueCoords(0, 0)).toEqual({ lat: 0, lng: 0 });
  });
});
