import { describe, expect, test } from "vitest";
import { officialGates as friendshipGates } from "../src/apps/friendship/gates";
import { friendshipMetrics } from "../src/apps/friendship/metrics";
import { friendshipPackMatcher } from "../src/apps/friendship/packMatcher";
import { runFriendshipWorld } from "../src/apps/friendship/world";

const noIntroductions = { name: "no introductions", propose: () => [] };

describe("Friendship gate with no measured friendship", () => {
  test("a run where no arm forms a friendship fails the friendship gate", () => {
    const empty = friendshipMetrics(runFriendshipWorld({ seed: 5, weeks: 8, n: 400, matcher: noIntroductions }));
    expect(empty.friendshipTrackShare).toBe(0);
    const gates = friendshipGates([empty], [empty], [empty]);
    const friendship = gates.find((gate) => gate.id === "friendship");
    expect(friendship?.value).toContain("0.0%");
    expect(friendship?.pass).toBe(false);
  });

  test("a run where the pack forms friendships and baselines form none passes the friendship gate", () => {
    const pack = friendshipMetrics(runFriendshipWorld({ seed: 5, weeks: 8, n: 400, matcher: friendshipPackMatcher() }));
    const empty = friendshipMetrics(runFriendshipWorld({ seed: 5, weeks: 8, n: 400, matcher: noIntroductions }));
    expect(pack.friendshipTrackShare).toBeGreaterThan(0);
    expect(empty.friendshipTrackShare).toBe(0);
    const gates = friendshipGates([pack], [empty], [empty]);
    const friendship = gates.find((gate) => gate.id === "friendship");
    expect(friendship?.pass).toBe(true);
  });
});
