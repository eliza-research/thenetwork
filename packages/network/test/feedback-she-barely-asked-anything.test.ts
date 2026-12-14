import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-barely-asked-anything", () => {
  test("feedback-she-barely-asked-anything", () => {
    expect(feedbackOf("She barely asked anything").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
