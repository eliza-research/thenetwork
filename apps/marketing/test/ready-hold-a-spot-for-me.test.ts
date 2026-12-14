import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-hold-a-spot-for-me", () => {
  test("ready-hold-a-spot-for-me", () => {
    expect(matchSocialObjection("Hold a spot for me")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
