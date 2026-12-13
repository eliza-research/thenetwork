import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection let me in", () => {
  test("let-me-in phrasing is ready to join", () => {
    expect(matchSocialObjection("let me in")).toBe("ready_to_join");
    expect(matchSocialObjection("I want in")).toBe("ready_to_join");
    expect(matchSocialObjection("count me in")).toBe("ready_to_join");
  });
});
