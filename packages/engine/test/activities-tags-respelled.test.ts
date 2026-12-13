import { describe, expect, test } from "vitest";
import { activitiesForTags } from "../src/packs/network/activities.ts";
describe("activitiesForTags respelled tags", () => {
  test("padded, capitalised and hyphenated tags match", () => {
    expect(activitiesForTags([" Board-Games "]).map(a => a.id)).toContain("board_game_cafe");
    expect(activitiesForTags(["LIVE MUSIC"]).map(a => a.id)).toContain("live_show");
    expect(activitiesForTags(["board_games"]).map(a => a.id)).toContain("board_game_cafe");
    expect(activitiesForTags(["not_a_tag"])).toEqual([]);
  });
});
