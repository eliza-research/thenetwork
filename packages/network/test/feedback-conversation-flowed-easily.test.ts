import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-conversation-flowed-easily", () => {
  test("feedback-conversation-flowed-easily", () => {
    expect(feedbackOf("Conversation flowed easily").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
