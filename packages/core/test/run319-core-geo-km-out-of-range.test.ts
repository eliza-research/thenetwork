import { describe, expect, test } from "vitest";
import { km } from "../src/geo.ts";

describe("core-geo-km-out-of-range", () => {
  test("core-geo-km-out-of-range", () => {
    expect(km({ lat: 91, lng: 0 }, { lat: 89, lng: 0 })).toBeNaN();
    expect(km({ lat: 0, lng: 181 }, { lat: 0, lng: 0 })).toBeNaN();
    expect(km({ lat: 40.7, lng: -74 }, { lat: 40.7, lng: -74 })).toBe(0);
  });
});
