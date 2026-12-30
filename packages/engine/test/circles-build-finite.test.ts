import { describe, expect, test } from "vitest";
import { laneLimits } from "../../core/src/generated/matchLane.ts";
import { buildCircles } from "../src/match/circles.ts";
import type { EntityId, MatchProfile } from "../src/match/profile.ts";
import type { MatchEdge } from "../src/match/search.ts";

const limits = laneLimits("Friend");
const floor = limits.circlePairFloor;

const prof = (id: string, ordinal: number, standing = 500, uncertainty = 10) =>
  ({ id: id as EntityId, memberId: id, ordinal, standing, uncertainty }) as unknown as MatchProfile;

const edge = (a: string, b: string, value: number): MatchEdge =>
  ({ a: a as EntityId, b: b as EntityId, value, key: `${a}|${b}` });

describe("buildCircles non-finite edge and standing hygiene", () => {
  test("ignores Infinity and NaN edges instead of forming non-finite circles", () => {
    const profiles = new Map<EntityId, MatchProfile>([
      ["a" as EntityId, prof("a", 0)],
      ["b" as EntityId, prof("b", 1)],
      ["c" as EntityId, prof("c", 2)],
    ]);
    const infCircles = buildCircles(
      [edge("a", "b", Number.POSITIVE_INFINITY), edge("b", "c", floor + 100), edge("a", "c", floor + 100)],
      profiles,
      limits,
      () => 1,
    );
    expect(infCircles).toEqual([]);

    const nanCircles = buildCircles(
      [edge("a", "b", Number.NaN), edge("b", "c", floor + 100), edge("a", "c", floor + 100)],
      profiles,
      limits,
      () => 1,
    );
    expect(nanCircles).toEqual([]);
  });

  test("a NaN edge does not corrupt ranking of valid circles sharing a member", () => {
    const profiles = new Map<EntityId, MatchProfile>([
      ["a" as EntityId, prof("a", 0)],
      ["b" as EntityId, prof("b", 1)],
      ["c" as EntityId, prof("c", 2)],
      ["d" as EntityId, prof("d", 3)],
      ["e" as EntityId, prof("e", 4)],
    ]);
    const valid = floor + 200;
    const weaker = floor + 50;
    // Triangle (a, b, c) has a NaN edge between a and b, so only (a, d, e) is valid.
    // Even if an extra valid weaker triangle (b, c, d) exists, the NaN edge must not
    // enter the graph or poison seed ordering.
    const circles = buildCircles(
      [
        edge("a", "b", Number.NaN),
        edge("b", "c", valid + 300),
        edge("a", "c", valid + 300),
        edge("a", "d", valid),
        edge("a", "e", valid),
        edge("d", "e", valid),
        edge("b", "d", weaker),
        edge("c", "d", weaker),
      ],
      profiles,
      limits,
      () => 1,
    );
    expect(circles).toHaveLength(1);
    expect(circles[0]!.members).toEqual(["a", "d", "e"]);
    expect(Number.isFinite(circles[0]!.evidence.pairValueTotal)).toBe(true);
    expect(Number.isFinite(circles[0]!.evidence.lowestPairValue)).toBe(true);
  });

  test("sanitizes non-finite profile standing and uncertainty in circle evidence", () => {
    const profiles = new Map<EntityId, MatchProfile>([
      ["a" as EntityId, prof("a", 0, Number.NaN, Number.NaN)],
      ["b" as EntityId, prof("b", 1, 0, 10)],
      ["c" as EntityId, prof("c", 2, 0, 10)],
    ]);
    const circles = buildCircles(
      [edge("a", "b", floor + 100), edge("b", "c", floor + 100), edge("a", "c", floor + 100)],
      profiles,
      limits,
      () => 1,
    );
    expect(circles).toHaveLength(1);
    expect(Number.isFinite(circles[0]!.evidence.standingLow)).toBe(true);
    expect(Number.isFinite(circles[0]!.evidence.standingHigh)).toBe(true);
    expect(Number.isFinite(circles[0]!.evidence.uncertaintyTotal)).toBe(true);
  });
});
