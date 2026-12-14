import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-mezzanine-was-lovely", () => {
  test("venue-the-mezzanine-was-lovely", () => {
    expect(venueFeedbackOf("The mezzanine was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
