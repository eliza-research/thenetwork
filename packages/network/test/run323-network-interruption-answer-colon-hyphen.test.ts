import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("network-interruption-answer-colon-hyphen", () => {
  test("network-interruption-answer-colon-hyphen", () => {
    expect(interruptionFeedbackAnswer("WORTH:YES friends-help abcd efgh ijkl mnop")).toEqual({ worthwhile: true, app: "friends-help", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH: NO slop abcd efgh ijkl mnop")).toEqual({ worthwhile: false, app: "slop", code: "abcdefghijklmnop" });
  });
});
