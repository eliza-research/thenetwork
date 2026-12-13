import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-would-meet-again", () => {
  test("feedback-would-meet-again", () => {
    expect(feedbackOf("Would meet again").sentiment).toBe("positive");
    expect(feedbackOf("We clicked").sentiment).toBe("positive");
  });
});
