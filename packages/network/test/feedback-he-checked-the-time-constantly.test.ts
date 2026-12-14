import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-checked-the-time-constantly", () => {
  test("feedback-he-checked-the-time-constantly", () => {
    expect(feedbackOf("He checked the time constantly").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
