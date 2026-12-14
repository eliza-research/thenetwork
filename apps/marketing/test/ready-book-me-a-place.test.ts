import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-book-me-a-place", () => {
  test("ready-book-me-a-place", () => {
    expect(matchSocialObjection("Book me a place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
