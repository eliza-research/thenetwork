import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-conversation-was-effortless", () => {
  test("feedback-conversation-was-effortless", () => {
    expect(feedbackOf("Conversation was effortless").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
