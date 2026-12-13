import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-runs-this", () => {
  test("objection-who-runs-this", () => {
    expect(matchSocialObjection("Who runs this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("Who is behind this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
