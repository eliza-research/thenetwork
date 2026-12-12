import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("really fun feedback sentiment", () => {
  it("reads really/lots of fun as positive like super fun", () => {
    expect(feedbackOf("it was really fun").sentiment).toBe("positive");
    expect(feedbackOf("we had lots of fun").sentiment).toBe("positive");
    expect(feedbackOf("it was super fun").sentiment).toBe("positive");
    expect(feedbackOf("it was not really fun").sentiment).not.toBe("positive");
  });
});
