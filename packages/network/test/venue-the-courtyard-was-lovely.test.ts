import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-courtyard-was-lovely", () => {
  test("venue-the-courtyard-was-lovely", () => {
    expect(venueFeedbackOf("The courtyard was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
