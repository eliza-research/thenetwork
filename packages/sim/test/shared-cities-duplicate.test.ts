import { describe, expect, test } from "vitest";
import { sharedCities } from "../src/apps/slop/oracle.ts";

const persona = (cities: string[], presence: unknown[] = []) => ({
  stated: { homeZip: "10003", scope: { mode: "multi_city", cities }, maxMiles: 10000 },
  hidden: { homeCity: "nyc", presence },
}) as never;
const home = (presence: unknown[] = []) => ({
  stated: { homeZip: "10003", scope: { mode: "radius", miles: 10000 }, maxMiles: 10000 },
  hidden: { homeCity: "nyc", presence },
}) as never;

describe("sharedCities duplicate cities", () => {
  test("a repeated scope city and a repeated trip city count once", () => {
    expect(sharedCities(persona(["nyc", "nyc", "sf"]), persona(["nyc", "sf"]))).toEqual(["nyc", "sf"]);
    const trips = [{ city: "sf", weeks: [1] }, { city: "sf", weeks: [1] }];
    expect(sharedCities(home(trips), persona(["nyc", "sf"]), 1)).toEqual(["nyc", "sf"]);
  });

  test("distinct shared cities are kept and unshared ones stay out", () => {
    expect(sharedCities(persona(["nyc", "sf"]), persona(["sf", "nyc"]))).toEqual(["nyc", "sf"]);
    expect(sharedCities(persona(["nyc"]), persona(["sf"]))).toEqual([]);
  });
});
