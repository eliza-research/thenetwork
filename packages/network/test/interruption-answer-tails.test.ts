import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("interruptionFeedbackAnswer typed variants", () => {
  test("the canonical form still reads", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmnop"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
  });

  test("a grouped code, comma separators and a courtesy tail read the same", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcd efgh ijkl mnop"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth: no, friends, abcd-efgh-ijkl-mnop thanks"))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth yes friends abcdefghijklmnop please"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
  });

  test("repeated terminal punctuation reads the same as one mark", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmnop!!"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth no friends abcdefghijklmnop..."))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth: no, friends, abcd-efgh-ijkl-mnop thanks!!"))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
  });

  test("a short code or trailing words still read as no answer", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmno")).toBeUndefined();
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmnop whatever")).toBeUndefined();
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefghijklmno!!")).toBeUndefined();
  });
});
