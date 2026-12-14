import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-was-witty", () => {
  test("feedback-she-was-witty", () => {
    expect(feedbackOf("She was witty").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
