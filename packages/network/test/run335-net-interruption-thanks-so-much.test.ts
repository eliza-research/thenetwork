import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("net-interruption-thanks-so-much", () => {
  test("net-interruption-thanks-so-much", () => {
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd efgh ijkl mnop thank you so much")).toEqual({ worthwhile: true, app: "ntwrk", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH NO ntwrk abcd efgh ijkl mnop thanks")?.worthwhile).toBe(false); expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd efgh ijkl mnop thanks so much")?.worthwhile).toBe(true); expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd efgh ijkl mnop thank you so much.")?.worthwhile).toBe(true);
  });
});
