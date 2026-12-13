import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready to join phrasing", () => {
  test("how-do-I-join variants are ready_to_join", () => {
    expect(matchSocialObjection("how do I join?")).toBe("ready_to_join");
    expect(matchSocialObjection("how can I sign up?")).toBe("ready_to_join");
    expect(matchSocialObjection("where do I sign up?")).toBe("ready_to_join");
    expect(matchSocialObjection("how does it work?")).toBe("how_does_it_work");
  });
});
