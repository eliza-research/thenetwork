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

describe("weekly availability after-hours clock times", () => {
  test("after 8pm reads as evening, not the default daytime window", () => {
    const late = buildWeeklyAvailabilityMask(undefined, ["free weekdays after 8pm"]);
    const morning = buildWeeklyAvailabilityMask(undefined, ["weekday mornings"]);
    const evening = buildWeeklyAvailabilityMask(undefined, ["weekday evenings"]);
    expect(weeklyMaskOverlapHours(late, 0, morning, 0)).toBe(0);
    expect(weeklyMaskOverlapHours(late, 0, evening, 0)).toBeGreaterThan(0);
    const ten = buildWeeklyAvailabilityMask(undefined, ["free weekdays after 10pm"]);
    expect(weeklyMaskOverlapHours(ten, 0, morning, 0)).toBe(0);
    const am = buildWeeklyAvailabilityMask(undefined, ["free weekdays after 8am"]);
    expect(weeklyMaskOverlapHours(am, 0, morning, 0)).toBeGreaterThan(0);
  });
});
