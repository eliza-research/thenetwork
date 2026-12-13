import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-good-energy", () => {
  test("feedback-good-energy", () => {
    expect(feedbackOf("Such good energy").sentiment).toBe("positive");
    expect(feedbackOf("Good vibes").sentiment).toBe("positive");
  });
});
