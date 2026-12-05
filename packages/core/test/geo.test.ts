import { expect, test } from "vitest";
import { km } from "../src/geo.ts";

test("km stays finite for antipodal points", () => {
  const distance = km(
    { lat: 4.188978605957146, lng: -176.74979633844563 },
    { lat: -4.188978605957146, lng: 3.250203661554366 },
  );
  expect(Number.isFinite(distance)).toBe(true);
  expect(distance).toBeCloseTo(Math.PI * 6371, 6);
});

test("km is zero for identical points", () => {
  expect(km({ lat: 40.7128, lng: -74.006 }, { lat: 40.7128, lng: -74.006 })).toBe(0);
});
