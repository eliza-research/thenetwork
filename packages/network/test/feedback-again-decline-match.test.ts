import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf again-decline with match/pair verbs and a trailing no", () => {
  test("don't match/pair us again declines like don't meet again", () => {
    expect(feedbackOf("please don't match us again").again).toBe(false);
    expect(feedbackOf("don't pair us again").again).toBe(false);
    expect(feedbackOf("we clicked, but don't match us again").again).toBe(false);
  });

  test("a trailing no answers the again question no", () => {
    expect(feedbackOf("again? no thanks").again).toBe(false);
    expect(feedbackOf("meet again? no").again).toBe(false);
  });

  test("a real again still reads as again", () => {
    expect(feedbackOf("I'd meet again").again).toBe(true);
    expect(feedbackOf("we clicked, again soon please").again).toBe(true);
    expect(feedbackOf("meet again? no problem").again).toBe(true);
  });
});
