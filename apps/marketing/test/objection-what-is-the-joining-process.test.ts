import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-is-the-joining-process", () => {
  test("objection-what-is-the-joining-process", () => {
    expect(matchSocialObjection("What is the joining process")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
