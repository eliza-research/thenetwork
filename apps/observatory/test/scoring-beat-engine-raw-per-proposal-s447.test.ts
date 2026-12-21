import { describe, expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";

const line = (source: string, points: number, proposals: number) => ({
  source, label: source, points, proposals, accepted: 0, declined: 0, meetings: 0,
  showRate: 0, meanEnjoyment: 0, precision: 0, unsafe: 0,
  perProposal: Math.round((points / proposals) * 1000) / 1000,
});

describe("beat_engine mission", () => {
  test("a lead smaller than the scoreboard rounding still beats the engine", () => {
    const missions = evaluateMissions([], {
      now: 7 * 86_400_000, start: 0,
      community: () => undefined, newcomer: () => false,
      scores: [line("player", 100_004, 10_000), line("engine", 100_001, 10_000)],
    });
    expect(missions.find(m => m.id === "beat_engine")?.done).toBe(true);
  });
});
