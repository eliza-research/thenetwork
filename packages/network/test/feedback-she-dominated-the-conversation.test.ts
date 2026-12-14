import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-dominated-the-conversation", () => {
  test("feedback-she-dominated-the-conversation", () => {
    expect(feedbackOf("She dominated the conversation").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
