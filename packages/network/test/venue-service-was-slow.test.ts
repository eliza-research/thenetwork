import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-service-was-slow", () => {
  test("venue-service-was-slow", () => {
    expect(venueFeedbackOf("The service was slow").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The place was terrible").venueSentiment).toBe("disliked");
  });
});
