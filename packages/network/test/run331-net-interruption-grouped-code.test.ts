import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("net-interruption-grouped-code", () => {
  test("net-interruption-grouped-code", () => {
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcdefgh ijklmnop thank you so much")).toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
    expect(interruptionFeedbackAnswer("WORTH YES FRIENDS abcd efgh ijkl mnop thanks")).toEqual({ worthwhile: true, app: "friends", code: "abcdefghijklmnop" });
  });
});
