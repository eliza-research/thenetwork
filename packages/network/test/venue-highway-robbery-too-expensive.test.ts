import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf highway robbery", () => {
  it("reads highway robbery as too expensive, like a rip-off", () => {
    expect(venueFeedbackOf("the drinks were highway robbery").venueIssues).toEqual(["too_expensive"]);
    expect(venueFeedbackOf("it was highway robbery").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("the drinks were a rip-off").venueIssues).toEqual(["too_expensive"]);
  });
  it("keeps a negated or liked venue unread as too expensive", () => {
    expect(venueFeedbackOf("it was not highway robbery").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
