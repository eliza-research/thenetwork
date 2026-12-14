import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-book-my-seat", () => {
  test("ready-book-my-seat", () => {
    expect(matchSocialObjection("Book my seat")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
