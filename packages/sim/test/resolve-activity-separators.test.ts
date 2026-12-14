import { describe, expect, test } from "vitest";
import { resolveActivity } from "../src/plans.ts";

describe("resolveActivity separator spellings", () => {
  test("hyphenated activity ids resolve to the activity", () => {
    expect(resolveActivity("board-game-cafe")?.id).toBe("board_game_cafe");
    expect(resolveActivity("live-show")?.id).toBe("live_show");
    expect(resolveActivity("photo-walk")?.id).toBe("photo_walk");
  });

  test("underscored, spaced and label spellings still resolve, unknown stays unknown", () => {
    expect(resolveActivity("board_game_cafe")?.id).toBe("board_game_cafe");
    expect(resolveActivity("board game cafe")?.id).toBe("board_game_cafe");
    expect(resolveActivity("a live show")?.id).toBe("live_show");
    expect(resolveActivity("underwater-basket-weaving")).toBeUndefined();
  });
});
