import { describe, expect, test } from "vitest";
import { SLOP_CITIES, SLOP_DEFAULT_CITIES } from "../src/apps/slop/geo.ts";

describe("sim-slop-cities-frozen", () => {
  test("sim-slop-cities-frozen", () => {
    expect(Object.isFrozen(SLOP_CITIES)).toBe(true); expect(Object.isFrozen(SLOP_DEFAULT_CITIES)).toBe(true);
    expect(SLOP_CITIES).toContain("miami"); expect(SLOP_DEFAULT_CITIES).toEqual(["sf", "nyc", "la"]);
  });
});
