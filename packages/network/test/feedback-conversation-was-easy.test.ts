import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-conversation-was-easy", () => {
  test("feedback-conversation-was-easy", () => {
    expect(feedbackOf("The conversation was easy").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
