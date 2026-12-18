import { describe, expect, test } from "vitest";
import { officialGates as friendshipGates } from "../src/apps/friendship/gates";
import { friendshipMetrics } from "../src/apps/friendship/metrics";
import { friendshipPackMatcher } from "../src/apps/friendship/packMatcher";
import { runFriendshipWorld } from "../src/apps/friendship/world";

const noIntroductions = { name: "no introductions", propose: () => [] };

describe("V14 gate with no measured value", () => {
  test("a run where no arm makes an introduction fails the V14 gate", () => {
    const empty = friendshipMetrics(runFriendshipWorld({ seed: 5, weeks: 4, n: 400, matcher: noIntroductions }));
    expect(empty.v14).toBe(0);
    const gates = friendshipGates([empty], [empty], [empty]);
    const v14 = gates.find((gate) => gate.id === "v14");
    expect(v14?.value).toContain("0.0%");
    expect(v14?.pass).toBe(false);
  });

  test("a run where the pack measures value and a baseline measures none passes the V14 gate", () => {
    const pack = friendshipMetrics(runFriendshipWorld({ seed: 5, weeks: 4, n: 400, matcher: friendshipPackMatcher() }));
    const empty = friendshipMetrics(runFriendshipWorld({ seed: 5, weeks: 4, n: 400, matcher: noIntroductions }));
    expect(pack.v14).toBeGreaterThan(0);
    expect(empty.v14).toBe(0);
    const gates = friendshipGates([pack], [empty], [empty]);
    const v14 = gates.find((gate) => gate.id === "v14");
    expect(v14?.pass).toBe(true);
  });
});
