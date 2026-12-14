import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-conversation-was-dull", () => {
  test("feedback-conversation-was-dull", () => {
    expect(feedbackOf("The conversation was dull").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
