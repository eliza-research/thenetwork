import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-there-an-entry-tariff", () => {
  test("objection-is-there-an-entry-tariff", () => {
    expect(matchSocialObjection("Is there an entry tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
