import { describe, expect, test } from "vitest";
import { latLonToHex, SpatialIndex, type SpatialMemberInput } from "../src/spatialIndex.ts";

const member = (id: string, homeCity: string, zipFacetScope?: string): SpatialMemberInput => ({
  m: { id, age: 30, state: "active", homeCity, prefs: {} } as unknown as SpatialMemberInput["m"],
  held: false,
  tags: new Set<string>(),
  presence: [],
  // 90210 is Beverly Hills (market "la"); the members below live in nyc.
  allFacets: (zipFacetScope
    ? [{ id: `f-${id}`, memberId: id, kind: "fact", scope: zipFacetScope, value: "", tags: ["dating:zip:90210"], confidence: 1 }]
    : []) as unknown as SpatialMemberInput["allFacets"],
  lowExposureOrNew: false,
  statusPercentile: 0.5,
});

const build = () => new SpatialIndex(
  [
    member("a-private", "nyc", "agent_private"),
    member("b-opportunity", "nyc", "opportunity_specific"),
    member("c-matchable", "nyc", "matchable"),
    member("d-la", "la"),
  ],
  { now: 0, windowDays: 7, adultMin: 18, dim: 2, seed: 1 },
);

describe("SpatialIndex zip facet scope", () => {
  test("a zip tag on a non-matchable facet does not place the member in that market", () => {
    const index = build();
    const la = index.queryCandidates({ queryVec: [0, 0], channel: "match", cities: ["la"] });
    expect(la.ids).toContain("d-la");
    expect(la.ids).toContain("c-matchable");
    expect(la.ids).not.toContain("a-private");
    expect(la.ids).not.toContain("b-opportunity");

    const beverlyHillsHex = latLonToHex(34.1005, -118.4146, 6).key;
    for (const id of ["a-private", "b-opportunity"]) {
      const slot = index.idToSlot.get(id)!;
      const cells = (index.memberHex6.get(slot) ?? []).map(c => c.key);
      expect(cells).not.toContain(beverlyHillsHex);
    }
    const matchableSlot = index.idToSlot.get("c-matchable")!;
    expect((index.memberHex6.get(matchableSlot) ?? []).map(c => c.key)).toContain(beverlyHillsHex);
  });
});
