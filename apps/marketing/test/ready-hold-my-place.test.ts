import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-hold-my-place", () => {
  test("ready-hold-my-place", () => {
    expect(matchSocialObjection("Hold my place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
