import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-was-distant", () => {
  test("feedback-he-was-distant", () => {
    expect(feedbackOf("He was distant").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
