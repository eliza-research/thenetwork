import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-kept-interrupting-me", () => {
  test("feedback-he-kept-interrupting-me", () => {
    expect(feedbackOf("He kept interrupting me").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
