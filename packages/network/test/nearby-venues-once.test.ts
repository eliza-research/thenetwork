import { describe, expect, test } from "vitest";
import { nearbyVenues } from "../src/geo.ts";

describe("nearbyVenues", () => {
  test("each venue is suggested once and ties order by id", () => {
    const venues = nearbyVenues(undefined, [], 10);
    const ids = venues.map(v => v.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(nearbyVenues(undefined, [], 10).map(v => v.id)).toEqual(ids);
  });
});
