import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("weekends/groups work profile cues", () => {
  it("reads weekends/groups work like evenings work", () => {
    expect(extractProfile("weekends work for me").weekends).toBe(true);
    expect(extractProfile("groups work for me").groups).toBe(true);
    expect(extractProfile("evenings work for me").eveningsOpen).toBe(true);
    expect(extractProfile("evenings don't work for me").eveningsOpen).toBe(false);
  });
});
