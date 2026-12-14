import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-add-my-name-to-the-list", () => {
  test("ready-add-my-name-to-the-list", () => {
    expect(matchSocialObjection("Add my name to the list")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
