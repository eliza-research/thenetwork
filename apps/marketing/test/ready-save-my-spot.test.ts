import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-save-my-spot", () => {
  test("ready-save-my-spot", () => {
    expect(matchSocialObjection("Save my spot")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
