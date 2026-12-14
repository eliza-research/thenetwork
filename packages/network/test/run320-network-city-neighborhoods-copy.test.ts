import { describe, expect, test } from "vitest";
import { cityNeighborhoods } from "../src/geo.ts";

describe("network-city-neighborhoods-copy", () => {
  test("network-city-neighborhoods-copy", () => {
    const first = cityNeighborhoods("nyc");
    const n = first.length;
    first.length = 0;
    expect(cityNeighborhoods("nyc")).toHaveLength(n);
    expect(cityNeighborhoods("sf").length).toBeGreaterThan(0);
  });
});
