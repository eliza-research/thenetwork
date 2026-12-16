import { describe, expect, test } from "vitest";
import { scoreboard } from "../src/scoring.ts";

describe("scoreboard extra points", () => {
  test("a non-finite extra does not poison the player's points", () => {
    expect(scoreboard([], { player: Number.NaN })[0]?.points).toBe(0);
    expect(scoreboard([], { player: Number.POSITIVE_INFINITY })[0]?.points).toBe(0);
    expect(scoreboard([], { player: -25 })[0]?.points).toBe(-25);
  });
});
