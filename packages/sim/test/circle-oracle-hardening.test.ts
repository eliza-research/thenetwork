import { describe, expect, it } from "vitest";
import { laneLimits } from "../../core/src/generated/matchLane.ts";
import { isEntityId, type MatchProfile } from "../../engine/src/match/profile.ts";
import { bestPacking } from "../blocks/circleOracle.ts";

function makeProfile(id: string, memberId: string, ordinal: number): MatchProfile {
  if (!isEntityId(id)) throw new Error(`invalid entity id: ${id}`);
  return {
    id,
    memberId,
    ordinal,
    lane: "Friend",
    side: "Peer",
    market: "nyc",
    standing: 500,
    uncertainty: 50,
    capacity: 1,
    offers: [],
    seeks: [],
    interests: [],
    traits: [],
  };
}

describe("circleOracle bestPacking hardening", () => {
  it("prevents the same memberId from being packed into multiple circles (bitmask n <= 31 and array n > 31 branches)", () => {
    const limits = laneLimits("Friend");
    const core = [
      makeProfile("p0", "A", 0),
      makeProfile("p1", "B", 1),
      makeProfile("p2", "C", 2),
      makeProfile("p3", "A", 3),
      makeProfile("p4", "D", 4),
      makeProfile("p5", "E", 5),
    ];
    const inTriple = (a: MatchProfile, b: MatchProfile) => {
      const firstTriple = new Set(["p0", "p1", "p2"]);
      const secondTriple = new Set(["p3", "p4", "p5"]);
      if (firstTriple.has(a.id) && firstTriple.has(b.id)) return 500;
      if (secondTriple.has(a.id) && secondTriple.has(b.id)) return 500;
      return -1;
    };

    const small = bestPacking(core, limits, inTriple, 0, 100_000);
    expect(small.exact).toBe(true);
    expect(small.value).toBe(1500);

    const padded = [
      ...core,
      ...Array.from({ length: 26 }, (_, k) => makeProfile(`iso-${k}`, `M${k}`, 6 + k)),
    ];
    const large = bestPacking(padded, limits, inTriple, 0, 100_000);
    expect(large.exact).toBe(true);
    expect(large.value).toBe(1500);
  });

  it("still packs multiple member-disjoint circles when memberIds are distinct", () => {
    const limits = laneLimits("Friend");
    const profiles = [
      makeProfile("p0", "A", 0),
      makeProfile("p1", "B", 1),
      makeProfile("p2", "C", 2),
      makeProfile("p3", "D", 3),
      makeProfile("p4", "E", 4),
      makeProfile("p5", "F", 5),
    ];
    const inTriple = (a: MatchProfile, b: MatchProfile) => {
      const firstTriple = new Set(["p0", "p1", "p2"]);
      const secondTriple = new Set(["p3", "p4", "p5"]);
      if (firstTriple.has(a.id) && firstTriple.has(b.id)) return 500;
      if (secondTriple.has(a.id) && secondTriple.has(b.id)) return 500;
      return -1;
    };
    const res = bestPacking(profiles, limits, inTriple, 0, 100_000);
    expect(res.exact).toBe(true);
    expect(res.value).toBe(3000);
  });

  it("returns 0 (or start) with exact=true on disabled circle lanes instead of 2*INT_MAX", () => {
    const profiles = [makeProfile("p0", "A", 0), makeProfile("p1", "B", 1)];
    const res = bestPacking(profiles, laneLimits("Love"), () => 500, 0, 100_000);
    expect(res).toEqual({ value: 0, exact: true, nodes: 0 });
  });
});
