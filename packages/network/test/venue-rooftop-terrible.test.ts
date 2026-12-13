import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-rooftop-terrible", () => {
  test("venue-rooftop-terrible", () => {
    expect(venueFeedbackOf("The rooftop was terrible").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The place was terrible").venueSentiment).toBe("disliked");
  });
});
