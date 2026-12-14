import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-was-condescending", () => {
  test("feedback-she-was-condescending", () => {
    expect(feedbackOf("She was condescending").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
