import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("matchSocialObjection hidden fees", () => {
  test("plural fees and hidden charges read as pricing", () => {
    expect(matchSocialObjection("any hidden fees?")).toBe("is_it_free");
    expect(matchSocialObjection("are there hidden charges?")).toBe("is_it_free");
    expect(matchSocialObjection("what is the fee?")).toBe("is_it_free");
    expect(matchSocialObjection("sounds great")).toBeNull();
  });
});
