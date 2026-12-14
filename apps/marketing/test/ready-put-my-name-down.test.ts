import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-put-my-name-down", () => {
  test("ready-put-my-name-down", () => {
    expect(matchSocialObjection("Put my name down")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
