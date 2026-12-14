import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-seemed-nervous", () => {
  test("feedback-he-seemed-nervous", () => {
    expect(feedbackOf("He seemed nervous").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
