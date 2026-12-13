import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-how-can-i-join", () => {
  test("ready-how-can-i-join", () => {
    expect(matchSocialObjection("How can I join?")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
