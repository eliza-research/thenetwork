import { describe, expect, test } from "vitest";
import { withinTransitTolerance } from "../src/packs/friendship/geo.ts";

describe("withinTransitTolerance bounds", () => {
  test("an infinite tolerance or a negative trip does not pass", () => {
    expect(withinTransitTolerance(600, Infinity, 0)).toBe(false);
    expect(withinTransitTolerance(600, 0, Infinity)).toBe(false);
    expect(withinTransitTolerance(-5, 0, 0)).toBe(false);
    expect(withinTransitTolerance(10, -20, 40)).toBe(false);
    expect(withinTransitTolerance(NaN, 30, 30)).toBe(false);
  });

  test("finite trips within the combined tolerance still pass", () => {
    expect(withinTransitTolerance(45, 20, 25)).toBe(true);
    expect(withinTransitTolerance(46, 20, 25)).toBe(false);
    expect(withinTransitTolerance(0, 0, 0)).toBe(true);
  });
});
