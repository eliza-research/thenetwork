import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection strings attached", () => {
  test("strings attached is a pricing objection, no strings is not", () => {
    expect(matchSocialObjection("Any strings attached?")).toBe("is_it_free");
    expect(matchSocialObjection("Are there strings attached")).toBe("is_it_free");
    expect(matchSocialObjection("No strings attached, sign me up")).toBe("ready_to_join");
  });
});
