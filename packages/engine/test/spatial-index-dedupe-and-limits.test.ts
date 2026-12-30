import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { SpatialIndex, type SpatialMemberInput } from "../src/spatialIndex.ts";
import { baseMember } from "../src/testkit.ts";

function makeInput(id: string, overrides: Partial<SpatialMemberInput> = {}): SpatialMemberInput {
  return {
    m: baseMember(id, { age: 28 }),
    held: false,
    tags: new Set(["coffee"]),
    profileEmb: [1, 0, 0, 0],
    capEmb: [1, 0, 0, 0],
    desireEmb: [1, 0, 0, 0],
    presence: [],
    allFacets: [],
    lowExposureOrNew: false,
    statusPercentile: 0.5,
    ...overrides,
  };
}

describe("SpatialIndex duplicate member deduplication and finite query limits", () => {
  test("duplicate member ids are deduplicated so anchorId never appears in its own query results", () => {
    const idx = new SpatialIndex(
      [makeInput("m0"), makeInput("m0"), makeInput("m1")],
      { now: 1_700_000_000_000, windowDays: 14, adultMin: 18, dim: 4, seed: 1 },
    );
    expect(idx.indexedCount).toBe(2);
    const res = idx.queryCandidates({
      queryVec: [1, 0, 0, 0],
      channel: "match",
      anchorId: "m0" as MemberId,
    });
    expect(res.ids).toEqual(["m1"]);
    expect(res.ids).not.toContain("m0");
  });

  test("duplicate member entries fail closed when any entry is held, paused, or a minor", () => {
    const idx = new SpatialIndex(
      [
        makeInput("m0"),
        makeInput("m0", { held: true }),
        makeInput("m1"),
        makeInput("m1", { m: baseMember("m1", { age: 16 }) }),
        makeInput("m2"),
      ],
      { now: 1_700_000_000_000, windowDays: 14, adultMin: 18, dim: 4, seed: 1 },
    );
    expect(idx.hasMember("m0" as MemberId)).toBe(false);
    expect(idx.hasMember("m1" as MemberId)).toBe(false);
    expect(idx.hasMember("m2" as MemberId)).toBe(true);
    expect(idx.indexedCount).toBe(1);
  });

  test("queryCandidates falls back to default limits when candidateLimit or exposureFloorShare is NaN on large shards", () => {
    const members: SpatialMemberInput[] = [];
    for (let i = 0; i < 420; i++) {
      members.push(makeInput(`m${String(i).padStart(3, "0")}`, { lowExposureOrNew: i % 5 === 0 }));
    }
    const idx = new SpatialIndex(members, { now: 1_700_000_000_000, windowDays: 14, adultMin: 18, dim: 4, seed: 1 });
    const res = idx.queryCandidates({
      queryVec: [1, 0, 0, 0],
      channel: "match",
      anchorId: "m000" as MemberId,
      tags: new Set(["coffee"]),
      candidateLimit: Number.NaN,
      exposureFloorShare: Number.NaN,
    });
    expect(res.exact).toBe(false);
    expect(res.ids.length).toBeGreaterThanOrEqual(120);
  });
});
