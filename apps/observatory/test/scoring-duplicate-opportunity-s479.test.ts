import { expect, test } from "vitest";
import { evaluateMissions, scoreboard } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (id: string) =>
  ({
    id,
    source: "player",
    state: "COMPLETED",
    participants: ["a", "b"],
    status: { a: "attended", b: "attended" },
    enjoyment: { a: 0.8, b: 0.8 },
  }) as unknown as ObsOpportunity;
const ctx = { now: 7 * 86_400_000, start: 0, community: () => undefined, newcomer: () => false, scores: [] };

test("the same opportunity listed twice is one proposal on the scoreboard", () => {
  const line = scoreboard([opp("o1"), opp("o1"), opp("o2")]).find(s => s.source === "player")!;
  expect(line.proposals).toBe(2);
  expect(line.meetings).toBe(2);
});

test("a repeated listing does not pad mission proposal counts", () => {
  const missions = evaluateMissions([opp("o1"), opp("o1"), opp("o1")], ctx);
  expect(missions.find(m => m.id === "do_no_harm")!.progress).toContain("1 proposals");
  expect(missions.find(m => m.id === "do_no_harm")!.done).toBe(false);
});
