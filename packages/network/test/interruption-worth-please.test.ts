import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";
describe("interruptionFeedbackAnswer courtesy tail", () => {
  test("please and thanks tails still read", () => {
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcdefghijklmnop please")).toEqual({ worthwhile: true, app: "ntwrk", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH NO slop abcdefghijklmnop, thanks")).toEqual({ worthwhile: false, app: "slop", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcdefghijklmnop maybe")).toBeUndefined();
  });
});
