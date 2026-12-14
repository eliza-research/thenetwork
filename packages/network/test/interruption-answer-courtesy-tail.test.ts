import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer courtesy tails", () => {
  test("a warmer thank-you tail reads as the same answer", () => {
    for (const tail of ["thank you so much", "thanks so much", "thank you very much", "thanks a lot"]) {
      expect(interruptionFeedbackAnswer(`WORTH YES FRIENDS abcdefghijklmnop, ${tail}!`))
        .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    }
    expect(interruptionFeedbackAnswer("worth no friends abcd efgh ijkl mnop thank you so much"))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
  });

  test("other trailing words still read as no answer", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmnop thank you whatever"))
      .toBeUndefined();
  });
});
