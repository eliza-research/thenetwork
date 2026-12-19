import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer typed variants", () => {
  test("the canonical form still reads", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
  });

  test("a grouped code, comma separators and a courtesy tail read the same", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcd efgh ijkl mnop"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth: no, friendship, abcd-efgh-ijkl-mnop thanks"))
      .toEqual({ worthwhile: false, app: "friendship", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth yes friendship abcdefghijklmnop please"))
      .toEqual({ worthwhile: true, app: "friendship", code: "abcdefghijklmnop" });
  });

  test("a short code or trailing words still read as no answer", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmno")).toBeUndefined();
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop whatever")).toBeUndefined();
  });
});
