import { describe, expect, test } from "vitest";
import { hexGridDisk, latLonToHex, SpatialIndex, type SpatialMemberInput } from "../src/spatialIndex.ts";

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

describe("spatialNeighbors ring", () => {
  test("a huge finite ring returns the indexed neighbours without enumerating the disk", () => {
    const index = new SpatialIndex([member("a"), member("b")], {
      now: 0, windowDays: 7, adultMin: 18, dim: 2, seed: 1,
    });
    expect(index.spatialNeighbors("a", 100000)).toEqual(["b"]);
    expect(index.spatialNeighbors("a", 0)).toEqual(["b"]);
  });
});
