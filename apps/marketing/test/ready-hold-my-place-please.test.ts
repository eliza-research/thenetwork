import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-hold-my-place-please", () => {
  test("ready-hold-my-place-please", () => {
    expect(matchSocialObjection("Hold my place please")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
