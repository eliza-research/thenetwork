import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-lovely-time", () => {
  test("feedback-lovely-time", () => {
    expect(feedbackOf("We had a lovely time").sentiment).toBe("positive");
    expect(feedbackOf("We had a good time").sentiment).toBe("positive");
  });
});
