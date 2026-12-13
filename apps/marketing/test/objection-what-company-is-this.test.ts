import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-company-is-this", () => {
  test("objection-what-company-is-this", () => {
    expect(matchSocialObjection("What company is this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
