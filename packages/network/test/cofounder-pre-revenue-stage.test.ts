import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("pre-revenue cofounder stage", () => {
  it("does not read pre-revenue as revenue stage", () => {
    expect(extractCofounderDetails("We are pre-revenue with a prototype").stage).toBe("prototype");
    expect(extractCofounderDetails("pre-revenue, just an idea").stage).toBe("idea");
    expect(extractCofounderDetails("We have revenue").stage).toBe("revenue");
  });
});
