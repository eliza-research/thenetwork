import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";
describe("interruptionFeedbackAnswer code separators", () => {
  test("a code grouped with dots or underscores reads the same", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcd.efgh.ijkl.mnop"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("worth no friends abcd_efgh_ijkl_mnop"))
      .toEqual({ worthwhile: false, app: "friends", code: "abcdefghijklmnop" });
  });
  test("space grouping and short codes are unchanged", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcd efgh ijkl mnop"))
      .toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcd.efgh.ijkl.mno")).toBeUndefined();
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcd.efgh.ijkl.mnop whatever")).toBeUndefined();
  });
});
