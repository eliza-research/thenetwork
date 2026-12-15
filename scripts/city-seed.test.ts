import { describe, expect, test } from "vitest";
import { parseCitySeedArgs } from "./city-seed.ts";

describe("city-seed argument parsing", () => {
  test("the same city in different case spellings is seeded once", () => {
    expect(parseCitySeedArgs(["--city", "NYC,nyc"]).cities).toEqual(["nyc"]);
    expect(parseCitySeedArgs(["--city=Nyc", "--city", "NYC"]).cities).toEqual(["nyc"]);
    expect(parseCitySeedArgs(["--city", "sf,SF,nyc"]).cities).toEqual(["sf", "nyc"]);
  });

  test("distinct cities and flags still parse as before", () => {
    expect(parseCitySeedArgs(["--city", "nyc,sf", "--json"])).toEqual({ cities: ["nyc", "sf"], json: true, url: undefined });
    expect(() => parseCitySeedArgs([])).toThrow(/Missing required --city/);
  });
});
