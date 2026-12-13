import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready send me an invite", () => {
  test("ready send me an invite", () => {
    expect(matchSocialObjection("Send me an invite")).toBe("ready_to_join");
    expect(matchSocialObjection("How do I get an invite?")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
