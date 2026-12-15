import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("net-interruption-thank-you-hyphen", () => {
  test("net-interruption-thank-you-hyphen", () => {
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd efgh ijkl mnop thank-you")).toEqual({ worthwhile: true, app: "ntwrk", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH NO ntwrk abcdefghijklmnop thanks")?.worthwhile).toBe(false);
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd")).toBeUndefined();
  });
});
