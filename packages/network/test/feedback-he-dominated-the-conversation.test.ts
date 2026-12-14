import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-dominated-the-conversation", () => {
  test("feedback-he-dominated-the-conversation", () => {
    expect(feedbackOf("He dominated the conversation").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
