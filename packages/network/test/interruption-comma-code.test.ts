import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer comma-grouped code", () => {
  test("a code grouped with commas reads the same as the canonical form", () => {
    expect(interruptionFeedbackAnswer("WORTH YES, friendship, abcd, efgh, ijkl, mnop"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth no friendship abcd,efgh,ijkl,mnop thanks"))
      .toEqual({ worthwhile: false, app: "friendship", code: "abcdefghijklmnop" });
  });

  test("the canonical and space-grouped forms still read, and a short code does not", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcd efgh ijkl mnop"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH YES, friendship, abcd, efgh, ijkl, mno"))
      .toBeUndefined();
  });
});
