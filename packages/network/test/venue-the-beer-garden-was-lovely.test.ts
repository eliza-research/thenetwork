import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-beer-garden-was-lovely", () => {
  test("venue-the-beer-garden-was-lovely", () => {
    expect(venueFeedbackOf("The beer garden was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
