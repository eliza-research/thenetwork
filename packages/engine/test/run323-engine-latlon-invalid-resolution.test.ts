import { describe, expect, test } from "vitest";
import { latLonToHex } from "../src/spatialIndex.ts";

describe("engine-latlon-invalid-resolution", () => {
  test("engine-latlon-invalid-resolution", () => {
    expect(() => latLonToHex(40.7, -74, 9 as never)).toThrow();
    expect(latLonToHex(40.7, -74, 6).key).toMatch(/^h6:-?\d+:-?\d+$/);
  });
});
