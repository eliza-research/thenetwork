import { describe, expect, test } from "vitest";
import { distanceMeters } from "../src/services/venue-search.ts";

describe("mock-distance-invalid-coords", () => {
  test("mock-distance-invalid-coords", () => {
    expect(distanceMeters({ latitude: 0, longitude: 0 }, 91, 0)).toBeNaN();
    expect(distanceMeters({ latitude: 40.7, longitude: -74 }, 40.7, -74)).toBe(0);
  });
});
