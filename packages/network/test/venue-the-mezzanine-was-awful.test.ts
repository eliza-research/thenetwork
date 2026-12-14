import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-mezzanine-was-awful", () => {
  test("venue-the-mezzanine-was-awful", () => {
    expect(venueFeedbackOf("The mezzanine was awful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
