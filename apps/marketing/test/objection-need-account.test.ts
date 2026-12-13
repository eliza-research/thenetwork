import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection need account", () => {
  test("do i need an account is a how-it-works objection", () => {
    expect(matchSocialObjection("Do I need an account?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
