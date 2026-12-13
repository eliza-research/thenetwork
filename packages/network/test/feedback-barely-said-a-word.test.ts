import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-barely-said-a-word", () => {
  test("feedback-barely-said-a-word", () => {
    expect(feedbackOf("She barely said a word").sentiment).toBe("negative");
    expect(feedbackOf("No chemistry").sentiment).toBe("negative");
  });
});
