import { describe, expect, test } from "vitest";
import { scoreboard, scoreOpportunity } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = {
  source: "player",
  state: "PROPOSED",
  participants: ["a", "a", "b"],
  status: { a: "accepted", b: "declined" },
  enjoyment: {},
} as unknown as ObsOpportunity;

describe("scoring duplicated participants", () => {
  test("one member listed twice earns the acceptance points once", () => {
    const score = scoreOpportunity(opp);
    expect(score.points).toBe(8);
    expect(score.parts).toEqual([
      { label: "1 accepted", points: 10 },
      { label: "1 declined", points: -2 },
    ]);
  });

  test("the scoreboard counts the duplicated member once", () => {
    const [player] = scoreboard([opp]);
    expect(player).toMatchObject({ proposals: 1, accepted: 1, declined: 1, points: 8 });
  });
});
