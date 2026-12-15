import { describe, expect, test } from "vitest";
import { travelMinutes } from "../src/geo.ts";

describe("net-travel-minutes-nan", () => {
  test("net-travel-minutes-nan", () => {
    const place = (lat: number) => ({ name: "x", borough: "Manhattan", lat, lng: -73.99 }) as never;
    expect(travelMinutes(place(Number.NaN), place(40.7))).toBe(Infinity);
    expect(travelMinutes(place(40.7), place(40.7))).toBe(0);
  });
});
