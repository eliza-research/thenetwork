import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-register-my-name", () => {
  test("ready-register-my-name", () => {
    expect(matchSocialObjection("Register my name")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
