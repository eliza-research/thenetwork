import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-joining-free", () => {
  test("objection-is-joining-free", () => {
    expect(matchSocialObjection("Is joining free")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
