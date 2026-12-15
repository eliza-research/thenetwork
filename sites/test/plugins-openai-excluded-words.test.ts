import { describe, expect, test } from "vitest";
import { OPENAI_EXCLUDED } from "../../plugins/build.ts";

describe("OpenAI excluded terms", () => {
  test("a longer innocent word containing an excluded term is not excluded", () => {
    for (const text of ["validating your profile", "a sloppy draft", "reorientation notes", "candidate updates"]) {
      expect(text, text).not.toMatch(OPENAI_EXCLUDED);
    }
  });

  test("the excluded terms themselves still match", () => {
    for (const text of ["slop.date", "slop-date", "dating", "a date", "romantic", "romantically", "romance", "orientation"]) {
      expect(text, text).toMatch(OPENAI_EXCLUDED);
    }
  });
});
