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

describe("weekly availability day ranges", () => {
  test("a day range covers the days between its endpoints", () => {
    const range = buildWeeklyAvailabilityMask(undefined, ["free mon-fri evenings"]);
    const wed = buildWeeklyAvailabilityMask(undefined, ["wed evening"]);
    const sat = buildWeeklyAvailabilityMask(undefined, ["sat evening"]);
    expect(weeklyMaskOverlapHours(range, 0, wed, 0)).toBeGreaterThan(0);
    expect(weeklyMaskOverlapHours(range, 0, sat, 0)).toBe(0);
    const through = buildWeeklyAvailabilityMask(undefined, ["free monday through friday evenings"]);
    const thu = buildWeeklyAvailabilityMask(undefined, ["thu evening"]);
    expect(weeklyMaskOverlapHours(through, 0, thu, 0)).toBeGreaterThan(0);
    const wrap = buildWeeklyAvailabilityMask(undefined, ["free fri-mon mornings"]);
    const sun = buildWeeklyAvailabilityMask(undefined, ["sun morning"]);
    expect(weeklyMaskOverlapHours(wrap, 0, sun, 0)).toBeGreaterThan(0);
    const list = buildWeeklyAvailabilityMask(undefined, ["free tue/thu evenings"]);
    expect(weeklyMaskOverlapHours(list, 0, wed, 0)).toBe(0);
  });
});
