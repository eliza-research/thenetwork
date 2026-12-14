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

describe("weekly availability lunch and brunch windows", () => {
  test("\"lunchtime\" and \"brunch\" read as their daytime windows, not the default window", () => {
    const lunch = buildWeeklyAvailabilityMask(undefined, ["sat lunch"]);
    const lunchtime = buildWeeklyAvailabilityMask(undefined, ["sat lunchtime"]);
    const evening = buildWeeklyAvailabilityMask(undefined, ["sat evening"]);
    expect(weeklyMaskOverlapHours(lunchtime, 0, lunch, 0)).toBe(3);
    expect(weeklyMaskOverlapHours(lunchtime, 0, evening, 0)).toBe(0);
    const brunch = buildWeeklyAvailabilityMask(undefined, ["sat brunch"]);
    const morning = buildWeeklyAvailabilityMask(undefined, ["sat morning"]);
    expect(weeklyMaskOverlapHours(brunch, 0, morning, 0)).toBe(5);
    expect(weeklyMaskOverlapHours(brunch, 0, evening, 0)).toBe(0);
    const bare = buildWeeklyAvailabilityMask(undefined, ["free lunchtime"]);
    expect(weeklyMaskOverlapHours(bare, 0, lunch, 0)).toBe(3);
    expect(weeklyMaskOverlapHours(bare, 0, evening, 0)).toBe(0);
  });
});
