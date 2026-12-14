import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-this-all-work", () => {
  test("objection-how-does-this-all-work", () => {
    expect(matchSocialObjection("How does this all work")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
