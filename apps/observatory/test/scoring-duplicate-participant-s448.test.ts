import { describe, expect, test } from "vitest";
import { scoreboard, scoreOpportunity } from "../src/scoring.ts";

const opp = {
  source: "player", state: "COMPLETED",
  participants: ["a", "a", "b", "b"],
  status: { a: "attended", b: "no_show" },
  enjoyment: { a: 1, b: 0 },
} as unknown as Parameters<typeof scoreOpportunity>[0];

describe("duplicated participant listing", () => {
  test("one member listed twice is scored and counted once", () => {
    // Both statuses count as acceptance (+10 each), meeting 50% enjoyment = +50, b no-show -15: 55, not doubled.
    expect(scoreOpportunity(opp).points).toBe(55);
    const line = scoreboard([opp]).find(l => l.source === "player")!;
    expect(line.accepted).toBe(2);
    expect(line.showRate).toBe(0.5);
  });
});
