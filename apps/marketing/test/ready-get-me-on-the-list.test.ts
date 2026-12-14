import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-get-me-on-the-list", () => {
  test("ready-get-me-on-the-list", () => {
    expect(matchSocialObjection("Get me on the list")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
