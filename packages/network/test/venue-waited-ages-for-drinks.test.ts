import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-waited-ages-for-drinks", () => {
  test("venue-waited-ages-for-drinks", () => {
    expect(venueFeedbackOf("Waited ages for drinks").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was too crowded").venueIssues).toContain("too_crowded");
  });
});
