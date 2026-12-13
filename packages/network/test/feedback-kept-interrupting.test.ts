import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-kept-interrupting", () => {
  test("feedback-kept-interrupting", () => {
    expect(feedbackOf("He kept interrupting me").sentiment).toBe("negative");
    expect(feedbackOf("No chemistry").sentiment).toBe("negative");
  });
});
