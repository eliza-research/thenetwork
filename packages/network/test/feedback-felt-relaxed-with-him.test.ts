import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-felt-relaxed-with-him", () => {
  test("feedback-felt-relaxed-with-him", () => {
    expect(feedbackOf("Felt relaxed with him").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
