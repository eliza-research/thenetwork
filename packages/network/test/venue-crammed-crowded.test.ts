import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf crammed", () => {
  test("crammed and wall-to-wall read as too crowded like packed", () => {
    expect(venueFeedbackOf("it was packed").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("the place was crammed").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("it was wall-to-wall").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("the place was crammed").venueSentiment).toBe("disliked");
  });
  test("a negated crammed stays clean", () => {
    expect(venueFeedbackOf("it was not crammed").venueIssues).not.toContain("too_crowded");
  });
});
