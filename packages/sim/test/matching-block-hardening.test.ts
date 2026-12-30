import { describe, expect, it } from "vitest";
import { findCircleMemberOverlaps, groupFault, opennessFault } from "../blocks/matching.ts";
import type { MatchProfile, World } from "@thenetwork/engine";

function fakeProfile(id: string, memberId: string, standing = 50): MatchProfile {
  return {
    id,
    memberId,
    lane: "Friend",
    side: "Peer",
    standing,
    uncertainty: 5,
    ordinal: 1,
    capacity: 1,
  } as unknown as MatchProfile;
}

describe("matching block circle and openness fault hardening", () => {
  it("groupFault rejects duplicate members within a single circle and empty circles", () => {
    const fakeWorld = {
      match: {
        value: () => 200,
      },
    } as unknown as World;

    expect(groupFault(fakeWorld, "Friend", [])).toMatch(/empty circle/i);

    const p1a = fakeProfile("prof_1a", "m1");
    const p1b = fakeProfile("prof_1b", "m1");
    const p2 = fakeProfile("prof_2", "m2");
    expect(groupFault(fakeWorld, "Friend", [p1a, p1b, p2])).toMatch(/duplicate member m1/i);

    const p3 = fakeProfile("prof_3", "m3");
    expect(groupFault(fakeWorld, "Friend", [p1a, p2, p3])).toBeNull();
  });

  it("findCircleMemberOverlaps flags members appearing across multiple circles", () => {
    expect(findCircleMemberOverlaps([["m1", "m2", "m3"], ["m4", "m5", "m6"]])).toEqual([]);
    expect(findCircleMemberOverlaps([["m1", "m2", "m3"], ["m3", "m4", "m5"]])).toEqual(["m3"]);
  });

  it("opennessFault fails closed with a fault string instead of crashing when Love or Cofounder openness is missing", () => {
    const emptyStated = {
      open: {
        love: new Map(),
        friend: new Map(),
        cofounder: new Map(),
      },
      group: () => "other",
    };

    expect(opennessFault("Love", ["m1", "m2"], emptyStated as never)).toMatch(/missing stated Love openness/i);
    expect(opennessFault("Cofounder", ["m1", "m2"], emptyStated as never)).toMatch(/missing stated Cofounder openness/i);
  });
});
