import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer two-half code", () => {
  test("a code grouped as two halves of eight reads as the same code", () => {
    expect(interruptionFeedbackAnswer("WORTH: YES, ntwrk, abcdefgh ijklmnop"))
      .toEqual({ worthwhile: true, app: "ntwrk", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH: NO, love, abcdefgh-ijklmnop"))
      .toEqual({ worthwhile: false, app: "love", code: "abcdefghijklmnop" });
  });

  test("the four-group and ungrouped spellings are unchanged", () => {
    expect(interruptionFeedbackAnswer("WORTH: YES, ntwrk, abcd efgh ijkl mnop")?.code).toBe("abcdefghijklmnop");
    expect(interruptionFeedbackAnswer("WORTH: YES, ntwrk, abcdefghijklmnop")?.code).toBe("abcdefghijklmnop");
    expect(interruptionFeedbackAnswer("WORTH: YES, ntwrk, abcdefgh ijklmno")).toBeUndefined();
  });
});
