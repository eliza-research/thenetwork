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

describe("weekly availability weeknights", () => {
  test("weeknights reads as weekday evenings, not the default daytime window", () => {
    const weeknights = buildWeeklyAvailabilityMask(undefined, ["free weeknights"]);
    const mornings = buildWeeklyAvailabilityMask(undefined, ["weekday mornings"]);
    expect(weeklyMaskOverlapHours(weeknights, 0, mornings, 0)).toBe(0);
    const evenings = buildWeeklyAvailabilityMask(undefined, ["weekday evenings"]);
    expect(weeklyMaskOverlapHours(weeknights, 0, evenings, 0)).toBe(30);
  });

  test("weeknights in a mixed entry stays on weekday evenings", () => {
    const mixed = buildWeeklyAvailabilityMask(undefined, ["Free weeknights and Sunday mornings"]);
    const sundayEvenings = buildWeeklyAvailabilityMask(undefined, ["Sunday evenings"]);
    expect(weeklyMaskOverlapHours(mixed, 0, sundayEvenings, 0)).toBe(0);
    const weekdayEvenings = buildWeeklyAvailabilityMask(undefined, ["weekday evenings"]);
    expect(weeklyMaskOverlapHours(mixed, 0, weekdayEvenings, 0)).toBe(30);
    const sundayMornings = buildWeeklyAvailabilityMask(undefined, ["Sunday mornings"]);
    expect(weeklyMaskOverlapHours(mixed, 0, sundayMornings, 0)).toBeGreaterThan(0);
    const weekdayMornings = buildWeeklyAvailabilityMask(undefined, ["weekday mornings"]);
    expect(weeklyMaskOverlapHours(mixed, 0, weekdayMornings, 0)).toBe(0);
  });
});
