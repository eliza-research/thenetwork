import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection what happens next", () => {
  test("objection what happens next", () => {
    expect(matchSocialObjection("What happens next?")).toBe("how_does_it_work");
    expect(matchSocialObjection("Walk me through it")).toBe("how_does_it_work");
    expect(matchSocialObjection("Tell me more")).toBe("how_does_it_work");
  });
});
