import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-library-was-lovely", () => {
  test("venue-the-library-was-lovely", () => {
    expect(venueFeedbackOf("The library was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
