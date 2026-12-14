import { describe, expect, test } from "vitest";
import { googleSearchCircle } from "../src/services/venue-search.ts";

describe("googleSearchCircle rectangle", () => {
  test("a rectangle with impossible corners is invalid, not ignored", () => {
    expect(googleSearchCircle({ rectangle: { low: { latitude: 999, longitude: 0 }, high: { latitude: 41, longitude: -73 } } })).toBeNull();
    expect(googleSearchCircle({ rectangle: { low: { latitude: 41, longitude: -74 }, high: { latitude: 40, longitude: -73 } } })).toBeNull();
    expect(googleSearchCircle({ rectangle: { low: { latitude: 40, longitude: -74 } } })).toBeNull();
    expect(googleSearchCircle({
      circle: { center: { latitude: 40, longitude: -74 }, radius: 1000 },
      rectangle: { low: { latitude: 40, longitude: -74 }, high: { latitude: 41, longitude: -73 } },
    })).toBeNull();
  });

  test("a valid rectangle and a valid circle keep their reading", () => {
    expect(googleSearchCircle({ rectangle: { low: { latitude: 40, longitude: -74 }, high: { latitude: 41, longitude: -73 } } })).toBeUndefined();
    expect(googleSearchCircle({ circle: { center: { latitude: 40, longitude: -74 }, radius: 1000 } }))
      .toEqual({ latitude: 40, longitude: -74, radius: 1000 });
    expect(googleSearchCircle(undefined)).toBeUndefined();
  });
});
