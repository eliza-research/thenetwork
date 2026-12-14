import { describe, expect, test } from "vitest";
import { NEIGHBORHOODS, nycVenues } from "../src/packs/friendship/geo.ts";

describe("engine-nyc-venues-prototype-family", () => {
  test("engine-nyc-venues-prototype-family", () => {
    const act = (family: string) => [{ id: "x", family, label: "a spot", setting: "indoor", ageMin: 0, costTier: 0 as const, allAges: true, adultPlans: true }]; expect(nycVenues(act("constructor")).length).toBeLessThan(NEIGHBORHOODS.length);
    expect(nycVenues(act("food")).length).toBeGreaterThan(0);
  });
});
