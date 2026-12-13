import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruption answer app ids", () => {
  test("digit and hyphen app ids read like plain ones", () => {
    expect(interruptionFeedbackAnswer("WORTH YES slop-2 abcdefghijklmnop")).toEqual({ worthwhile: true, app: "slop-2", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH NO app2 abcdefghijklmnop")?.worthwhile).toBe(false);
    expect(interruptionFeedbackAnswer("WORTH YES slop abcdefghijklmnop")?.app).toBe("slop");
    expect(interruptionFeedbackAnswer("WORTH YES slop xyz")).toBeUndefined();
  });
});
