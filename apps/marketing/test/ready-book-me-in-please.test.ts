import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-book-me-in-please", () => {
  test("ready-book-me-in-please", () => {
    expect(matchSocialObjection("Book me in please")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
