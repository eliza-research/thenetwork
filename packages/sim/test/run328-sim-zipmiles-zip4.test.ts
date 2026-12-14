import { describe, expect, test } from "vitest";
import { zipMiles } from "../src/apps/slop/geo.ts";

describe("sim-zipmiles-zip4", () => {
  test("sim-zipmiles-zip4", () => {
    expect(zipMiles("94103-1234", "94103")).toBe(0); expect(zipMiles(" 94103 ", "94103")).toBe(0); expect(Number.isFinite(zipMiles("94103-1234", "10003"))).toBe(true);
    expect(zipMiles("94103", "94103")).toBe(0); expect(zipMiles("00000", "94103")).toBe(Number.POSITIVE_INFINITY);
  });
});
