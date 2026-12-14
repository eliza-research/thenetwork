import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-was-dismissive", () => {
  test("feedback-he-was-dismissive", () => {
    expect(feedbackOf("He was dismissive").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
