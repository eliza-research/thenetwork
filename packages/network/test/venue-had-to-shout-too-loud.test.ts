import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf had to shout", () => {
  test("had to shout reads as too loud like couldn't hear", () => {
    expect(venueFeedbackOf("we couldn't hear each other").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("we had to shout to hear each other").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("we had to shout to hear each other").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("we had to shout over the music").venueIssues).toContain("too_loud");
  });

  test("a negated form and a liked venue stay unread as too loud", () => {
    expect(venueFeedbackOf("we never had to shout").venueIssues).not.toContain("too_loud");
    expect(venueFeedbackOf("she shouted hello across the park").venueIssues).not.toContain("too_loud");
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
