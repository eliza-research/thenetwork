import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-barely-spoke", () => {
  test("feedback-he-barely-spoke", () => {
    expect(feedbackOf("He barely spoke").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
