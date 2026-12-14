import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-save-me-a-spot", () => {
  test("ready-save-me-a-spot", () => {
    expect(matchSocialObjection("Save me a spot")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
