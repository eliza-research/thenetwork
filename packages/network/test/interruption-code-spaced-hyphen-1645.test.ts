import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer spaced-hyphen code", () => {
  test("a code grouped with spaced hyphens reads as the answer", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcd - efgh - ijkl - mnop"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth: no, friendship, abcd - efgh - ijkl - mnop thanks"))
      .toEqual({ worthwhile: false, app: "friendship", code: "abcdefghijklmnop" });
  });

  test("the existing groupings still read, and a short code still does not", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcd efgh ijkl mnop")?.code).toBe("abcdefghijklmnop");
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcd-efgh-ijkl-mnop")?.code).toBe("abcdefghijklmnop");
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcd - efgh - ijkl - mno")).toBeUndefined();
  });
});
