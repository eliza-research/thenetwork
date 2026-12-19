import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer fuller courtesy tail", () => {
  test("thanks a lot and thank you so much read like the plain courtesy tail", () => {
    const answer = { worthwhile: true, app: "friendship", code: "abcdefghijklmnop" };
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop thanks a lot")).toEqual(answer);
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop thank you so much")).toEqual(answer);
    expect(interruptionFeedbackAnswer("worth no friendship abcdefghijklmnop please thanks"))
      .toEqual({ worthwhile: false, app: "friendship", code: "abcdefghijklmnop" });
  });

  test("trailing words beyond the courtesy tail still read as no answer", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop thanks a lot whatever")).toBeUndefined();
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDSHIP abcdefghijklmnop thank you kindly")).toBeUndefined();
  });
});
