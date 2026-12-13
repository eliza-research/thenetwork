import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection app download", () => {
  test("app and download questions are how-it-works objections", () => {
    expect(matchSocialObjection("Is there an app?")).toBe("how_does_it_work");
    expect(matchSocialObjection("Do I need to download anything?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
