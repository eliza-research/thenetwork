import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-explain-the-process", () => {
  test("objection-explain-the-process", () => {
    expect(matchSocialObjection("Explain the process")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
