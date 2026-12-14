import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-add-my-name-please", () => {
  test("ready-add-my-name-please", () => {
    expect(matchSocialObjection("Add my name please")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
