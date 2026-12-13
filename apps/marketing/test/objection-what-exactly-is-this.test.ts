import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-exactly-is-this", () => {
  test("objection-what-exactly-is-this", () => {
    expect(matchSocialObjection("What exactly is this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("What is this?")).toBe("how_does_it_work");
  });
});
