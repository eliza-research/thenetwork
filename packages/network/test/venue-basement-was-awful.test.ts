import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-basement-was-awful", () => {
  test("venue-basement-was-awful", () => {
    expect(venueFeedbackOf("The basement was awful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
