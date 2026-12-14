import { describe, expect, test } from "vitest";
import { buildWeeklyAvailabilityMask, hexGridDisk, latLonToHex, SpatialIndex, weeklyMaskOverlapHours, type SpatialMemberInput } from "../src/spatialIndex.ts";

const member = (id: string): SpatialMemberInput => ({
  m: { id, age: 30, state: "active", homeCity: "nyc", prefs: {} } as unknown as SpatialMemberInput["m"],
  held: false,
  tags: new Set<string>(),
  presence: [],
  allFacets: [],
  lowExposureOrNew: false,
  statusPercentile: 0.5,
});

describe("SpatialIndex pool duplicates", () => {
  test("a duplicated pool id returns the member once, in pool order", () => {
    const index = new SpatialIndex([member("a"), member("b")], {
      now: 0, windowDays: 7, adultMin: 18, dim: 2, seed: 1,
    });
    const r = index.queryCandidates({ queryVec: [0, 0], channel: "match", pool: ["b", "b", "a", "b"] });
    expect(r).toEqual({ ids: ["b", "a"], exact: true });
  });
});

describe("hexGridDisk radius", () => {
  test("non-finite and negative radii give the centre cell; k=1 gives 7 cells", () => {
    const center = latLonToHex(40.7, -74, 6);
    expect(hexGridDisk(center, Number.POSITIVE_INFINITY)).toEqual([center.key]);
    expect(hexGridDisk(center, Number.NaN)).toEqual([center.key]);
    expect(hexGridDisk(center, -1)).toEqual([center.key]);
    expect(hexGridDisk(center, 1)).toHaveLength(7);
  });
});

describe("weekly availability noon bounds", () => {
  test("\"before noon\" ends at midday and \"after noon\" starts at midday", () => {
    const before = buildWeeklyAvailabilityMask(undefined, ["free sat before noon"]);
    const morning = buildWeeklyAvailabilityMask(undefined, ["sat morning"]);
    const afternoon = buildWeeklyAvailabilityMask(undefined, ["sat afternoon"]);
    expect(weeklyMaskOverlapHours(before, 0, morning, 0)).toBe(5);
    expect(weeklyMaskOverlapHours(before, 0, afternoon, 0)).toBe(0);
    const after = buildWeeklyAvailabilityMask(undefined, ["free sat after noon"]);
    expect(weeklyMaskOverlapHours(after, 0, morning, 0)).toBe(0);
    expect(weeklyMaskOverlapHours(after, 0, afternoon, 0)).toBeGreaterThan(0);
    const mornings = buildWeeklyAvailabilityMask(undefined, ["free sat mornings before noon"]);
    expect(weeklyMaskOverlapHours(mornings, 0, afternoon, 0)).toBe(0);
    const noon = buildWeeklyAvailabilityMask(undefined, ["free sat noon"]);
    expect(weeklyMaskOverlapHours(noon, 0, afternoon, 0)).toBeGreaterThan(0);
  });
});
