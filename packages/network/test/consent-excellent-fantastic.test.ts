import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("excellent/fantastic consent affirmation", () => {
  it("reads bare excellent/fantastic/wonderful like perfect", () => {
    for (const body of ["Excellent!", "Fantastic!", "Wonderful!", "Lovely!", "sounds brilliant", "Perfect!"]) {
      expect(consentOf(body).answer).toBe("yes");
    }
  });
});
