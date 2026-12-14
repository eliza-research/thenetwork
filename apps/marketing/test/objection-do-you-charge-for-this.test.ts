import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-do-you-charge-for-this", () => {
  test("objection-do-you-charge-for-this", () => {
    expect(matchSocialObjection("Do you charge for this")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
