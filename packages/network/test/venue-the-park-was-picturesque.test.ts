import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-park-was-picturesque", () => {
  test("venue-the-park-was-picturesque", () => {
    expect(venueFeedbackOf("The park was picturesque").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
