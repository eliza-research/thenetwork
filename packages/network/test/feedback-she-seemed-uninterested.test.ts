import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-seemed-uninterested", () => {
  test("feedback-she-seemed-uninterested", () => {
    expect(feedbackOf("She seemed uninterested").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
