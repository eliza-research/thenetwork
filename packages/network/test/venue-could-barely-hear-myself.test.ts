import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-could-barely-hear-myself", () => {
  test("venue-could-barely-hear-myself", () => {
    expect(venueFeedbackOf("Could barely hear myself").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
