import { describe, expect, test } from "vitest";
import { activityHints } from "../src/plans.ts";
describe("activityHints interest normalisation", () => {
  test("spaced/hyphenated/capitalised interests match activity tags", () => {
    expect(activityHints(["live_music"])).toContain("live_show");
    expect(activityHints(["Live Music"])).toContain("live_show");
    expect(activityHints([" board-games "])).toContain("board_game_cafe");
  });
  test("control: unknown interest hints nothing", () => {
    expect(activityHints(["astrology"])).toEqual([]);
  });
});
