import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-was-warm-and-funny", () => {
  test("feedback-she-was-warm-and-funny", () => {
    expect(feedbackOf("She was warm and funny").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
