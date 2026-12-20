import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf could not get a seat", () => {
  test("couldn't get a seat reads as bad seating like couldn't find a seat", () => {
    expect(venueFeedbackOf("we couldn't find a seat").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("we couldn't get a seat").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("we couldn't get a seat").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("I couldn't get a seat at the cafe").venueIssues).toContain("bad_seating");
  });

  test("getting a seat and a liked venue stay unread as bad seating", () => {
    expect(venueFeedbackOf("we got a seat easily").venueIssues).not.toContain("bad_seating");
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
