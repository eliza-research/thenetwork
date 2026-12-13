import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection how matching works", () => {
  test("objection how matching works", () => {
    expect(matchSocialObjection("How does matching work?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How are people matched?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
