import { describe, expect, test } from "vitest";
import { hood, transitMinutes } from "../src/packs/friendship/geo.ts";

describe("transitMinutes malformed neighborhoods", () => {
  const astoria = hood("Astoria")!;
  const parkSlope = hood("Park Slope")!;

  test("a non-finite coordinate is not a short trip", () => {
    expect(transitMinutes({ ...astoria, lat: Number.NaN }, parkSlope)).toBe(Number.POSITIVE_INFINITY);
    expect(transitMinutes(astoria, { ...parkSlope, lng: Number.POSITIVE_INFINITY })).toBe(Number.POSITIVE_INFINITY);
  });

  test("negative or non-finite access never makes a negative trip", () => {
    expect(transitMinutes({ ...astoria, access: -5 }, { ...astoria, access: -5 })).toBe(0);
    expect(transitMinutes({ ...astoria, access: Number.NaN }, { ...astoria, access: Number.NaN })).toBe(12);
    expect(transitMinutes({ ...astoria, access: -100 }, { ...parkSlope, access: -100 }))
      .toBe(transitMinutes({ ...astoria, access: 0 }, { ...parkSlope, access: 0 }));
  });

  test("valid neighborhoods keep their estimate", () => {
    expect(transitMinutes(astoria, parkSlope)).toBeGreaterThan(0);
    expect(transitMinutes(astoria, astoria)).toBe(Math.min(12, astoria.access));
  });
});
