import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-kept-looking-at-watch", () => {
  test("feedback-kept-looking-at-watch", () => {
    expect(feedbackOf("He kept looking at his watch").sentiment).toBe("negative");
    expect(feedbackOf("No chemistry").sentiment).toBe("negative");
  });
});
