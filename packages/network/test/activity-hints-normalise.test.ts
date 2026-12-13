import { describe, expect, test } from "vitest";
import { activityHints } from "../src/plans.ts";
describe("activityHints interest normalisation", () => {
  test("respelled interest tags hint the same activities", () => {
    expect(activityHints([" Board Games "])).toContain("board_game_cafe");
    expect(activityHints(["BOARD-GAMES"])).toContain("board_game_cafe");
    expect(activityHints(["board_games"])).toContain("board_game_cafe");
    expect(activityHints(["not_a_tag"])).toEqual([]);
  });
});
