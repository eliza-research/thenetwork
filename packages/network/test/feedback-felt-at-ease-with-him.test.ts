import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-felt-at-ease-with-him", () => {
  test("feedback-felt-at-ease-with-him", () => {
    expect(feedbackOf("Felt at ease with him").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
