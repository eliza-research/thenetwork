import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf intensifier issues", () => {
  test("reads so/very loud and noisy as too loud", () => {
    expect(venueFeedbackOf("The place was so loud").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was very noisy").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was really loud").venueIssues).toContain("too_loud");
  });

  test("reads very/extremely expensive and pricey as too expensive", () => {
    expect(venueFeedbackOf("The place was very expensive").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was extremely pricey").venueIssues).toContain("too_expensive");
  });

  test("a negated intensifier is not an issue", () => {
    expect(venueFeedbackOf("The place was not so loud").venueIssues).toEqual([]);
    expect(venueFeedbackOf("The place was not very expensive").venueIssues).toEqual([]);
  });
});
