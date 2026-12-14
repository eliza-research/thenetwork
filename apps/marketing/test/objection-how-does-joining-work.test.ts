import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-joining-work", () => {
  test("objection-how-does-joining-work", () => {
    expect(matchSocialObjection("How does joining work")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
