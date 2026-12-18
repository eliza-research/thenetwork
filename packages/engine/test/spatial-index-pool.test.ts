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

describe("SpatialIndex non-finite embeddings", () => {
  test("non-finite components do not poison fastDot or LSH buckets", () => {
    const members: SpatialMemberInput[] = [];
    for (let i = 0; i < 500; i++) {
      members.push({
        ...member(`m${String(i).padStart(4, "0")}`),
        profileEmb: [1, 0], capEmb: [1, 0], desireEmb: [1, 0],
      });
    }
    members.push({
      ...member("zz-nan"),
      profileEmb: [Number.NaN, Number.NaN],
      capEmb: [Number.POSITIVE_INFINITY, 0],
      desireEmb: [0, 0],
      matchFacetEmbs: [[Number.NaN, Number.NaN]],
      capFacetEmbs: [[Number.NaN, 1]],
    });
    const index = new SpatialIndex(members, {
      now: 0, windowDays: 7, adultMin: 18, dim: 2, seed: 1,
    });
    expect(index.fastDot("zz-nan", [1, 0], "match")).toBe(0);
    expect(index.fastDot("zz-nan", [1, 0], "caps")).toBe(0);
    expect(index.fastDot("m0000", [Number.NaN, 0], "match")).toBe(0);
    // A non-finite query must not collide with the non-finite member in
    // bucket 0 of every LSH table.
    const r = index.queryCandidates({
      queryVec: [Number.NaN, Number.NaN], channel: "match", candidateLimit: 10,
    });
    expect(r.exact).toBe(false);
    expect(r.ids).not.toContain("zz-nan");
  });
});
