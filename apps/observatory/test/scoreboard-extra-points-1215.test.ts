import { describe, expect, test } from "vitest";
import { scoreboard } from "../src/scoring.ts";

describe("scoreboard extra points", () => {
  test("a non-finite adjustment is no adjustment", () => {
    expect(scoreboard([], { player: Number.NaN })[0]).toMatchObject({ source: "player", points: 0, perProposal: 0 });
    expect(scoreboard([], { player: Number.POSITIVE_INFINITY })[0]?.points).toBe(0);
  });
  test("a finite adjustment still counts", () => {
    expect(scoreboard([], { player: 25 })[0]?.points).toBe(25);
    expect(scoreboard([], { player: -5 })[0]?.points).toBe(-5);
  });
});
