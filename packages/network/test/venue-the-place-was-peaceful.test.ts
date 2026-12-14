import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-place-was-peaceful", () => {
  test("venue-the-place-was-peaceful", () => {
    expect(venueFeedbackOf("The place was peaceful").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
