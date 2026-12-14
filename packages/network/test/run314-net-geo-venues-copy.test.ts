import { describe, expect, test } from "vitest";
import { venuesForCity } from "../src/geo.ts";

describe("net-geo-venues-copy", () => {
  test("net-geo-venues-copy", () => {
    const before = venuesForCity("nyc").length; venuesForCity("nyc").pop();
    expect(venuesForCity("nyc")).toHaveLength(before);
  });
});
