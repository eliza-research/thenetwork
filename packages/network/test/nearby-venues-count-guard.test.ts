import { describe, expect, it } from "vitest";
import { nearbyVenues } from "../src/geo.ts";

describe("nearbyVenues count guard", () => {
  it("a negative count returns none, not all-but-the-last", () => {
    expect(nearbyVenues(undefined, [], -1)).toEqual([]);
  });
  it("a non-finite count falls back to the default three", () => {
    expect(nearbyVenues(undefined, [], Number.NaN)).toHaveLength(3);
  });
  it("controls: a normal count is honoured", () => {
    expect(nearbyVenues(undefined, [], 2)).toHaveLength(2);
  });
});
