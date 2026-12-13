import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-how-do-i-get-started", () => {
  test("ready-how-do-i-get-started", () => {
    expect(matchSocialObjection("How do I get started?")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
