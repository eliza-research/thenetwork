import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue staff were rude", () => {
  test("venue staff were rude", () => {
    expect(venueFeedbackOf("The staff were rude").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The service was slow").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The place was terrible").venueSentiment).toBe("disliked");
  });
});
