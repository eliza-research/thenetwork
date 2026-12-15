import { describe, expect, test } from "vitest";
import { sharedCities } from "../src/apps/slop/oracle.ts";

describe("sim-sharedcities-duplicate", () => {
  test("sim-sharedcities-duplicate", () => {
    { const person = { stated: { homeZip: "10001", scope: { mode: "multi_city", cities: ["nyc", "nyc"] }, maxMiles: 50 }, hidden: { homeCity: "nyc", presence: [] } }; expect(sharedCities(person as never, person as never)).toEqual(["nyc"]); }
    { const person = { stated: { homeZip: "10001", scope: { mode: "multi_city", cities: ["nyc"] }, maxMiles: 50 }, hidden: { homeCity: "nyc", presence: [] } }; expect(sharedCities(person as never, person as never)).toEqual(["nyc"]); }
  });
});
