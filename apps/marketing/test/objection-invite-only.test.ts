import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection invite only", () => {
  test("invite-only questions are how-it-works objections", () => {
    expect(matchSocialObjection("Is this invite only?")).toBe("how_does_it_work");
    expect(matchSocialObjection("Do I need an invite?")).toBe("how_does_it_work");
    expect(matchSocialObjection("What is this?")).toBe("how_does_it_work");
  });
});
