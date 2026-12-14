import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer informal yes/no", () => {
  test("yep and yeah read as a worthwhile answer", () => {
    expect(interruptionFeedbackAnswer("WORTH YEP FRIENDS abcdefghijklmnop"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth yeah, friends, abcd efgh ijkl mnop thanks"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
  });

  test("nope and nah read as a not-worthwhile answer", () => {
    expect(interruptionFeedbackAnswer("WORTH NOPE FRIENDS abcdefghijklmnop"))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth: nah, friends, abcd-efgh-ijkl-mnop"))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
  });

  test("the canonical yes/no forms and junk answers are unchanged", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmnop")?.worthwhile).toBe(true);
    expect(interruptionFeedbackAnswer("WORTH NO FRIENDS abcdefghijklmnop")?.worthwhile).toBe(false);
    expect(interruptionFeedbackAnswer("WORTH MAYBE FRIENDS abcdefghijklmnop")).toBeUndefined();
    expect(interruptionFeedbackAnswer("WORTH YEP FRIENDS abcdefghijklmno")).toBeUndefined();
  });
});
