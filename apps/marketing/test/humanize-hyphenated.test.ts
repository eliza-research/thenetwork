import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize hyphenated labels", () => {
  test("hyphens separate words", () => {
    expect(humanize("sign-up_flow")).toBe("Sign Up Flow");
    expect(humanize("well-known")).toBe("Well Known");
    expect(humanize("follow_up")).toBe("Follow Up");
  });
});
