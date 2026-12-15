import { describe, expect, test } from "vitest";
import { nearbyVenues } from "../src/geo.ts";

describe("net-nearby-venues-padded-tag", () => {
  test("net-nearby-venues-padded-tag", () => {
    expect(nearbyVenues("Williamsburg", [" Chess "]).map(v => v.id)).toEqual(nearbyVenues("Williamsburg", ["chess"]).map(v => v.id));
    expect(nearbyVenues("Williamsburg", ["chess"]).length).toBeGreaterThan(0);
  });
});
