import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("crammed venue feedback", () => {
  test("a crammed venue reads as too crowded, like a packed venue", () => {
    expect(venueFeedbackOf("the bar was packed").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("the place was crammed").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("it was crammed in there").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("the place was crammed").venueSentiment).toBe("disliked");
  });

  test("a negated or cozy venue is not too crowded", () => {
    expect(venueFeedbackOf("it was not crammed").venueIssues).not.toContain("too_crowded");
    expect(venueFeedbackOf("the place was cozy").venueIssues).toEqual([]);
  });
});
