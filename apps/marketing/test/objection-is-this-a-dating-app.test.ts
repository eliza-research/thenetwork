import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-a-dating-app", () => {
  test("objection-is-this-a-dating-app", () => {
    expect(matchSocialObjection("Is this a dating app?")).toBe("how_does_it_work");
    expect(matchSocialObjection("What is this?")).toBe("how_does_it_work");
  });
});
