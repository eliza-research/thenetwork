import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-speakers-were-blaring", () => {
  test("venue-speakers-were-blaring", () => {
    expect(venueFeedbackOf("The speakers were blaring").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
