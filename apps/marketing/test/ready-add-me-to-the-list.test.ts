import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-add-me-to-the-list", () => {
  test("ready-add-me-to-the-list", () => {
    expect(matchSocialObjection("Add me to the list")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
