import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-staff-ignored-us", () => {
  test("venue-staff-ignored-us", () => {
    expect(venueFeedbackOf("The staff ignored us").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The place was terrible").venueSentiment).toBe("disliked");
  });
});
