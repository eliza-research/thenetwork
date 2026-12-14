import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-how-do-i-sign-up", () => {
  test("ready-how-do-i-sign-up", () => {
    expect(matchSocialObjection("How do I sign up")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
