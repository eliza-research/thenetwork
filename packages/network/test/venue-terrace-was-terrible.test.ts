import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-terrace-was-terrible", () => {
  test("venue-terrace-was-terrible", () => {
    expect(venueFeedbackOf("The terrace was terrible").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was terrible").venueSentiment).toBe("disliked");
  });
});
