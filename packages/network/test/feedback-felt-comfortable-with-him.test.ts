import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-felt-comfortable-with-him", () => {
  test("feedback-felt-comfortable-with-him", () => {
    expect(feedbackOf("Felt comfortable with him").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
