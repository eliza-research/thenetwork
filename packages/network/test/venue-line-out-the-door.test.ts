import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue line out the door", () => {
  it("reads a line out the door as too crowded, like too crowded", () => {
    expect(venueFeedbackOf("the line was out the door").venueIssues).toEqual(["too_crowded"]);
    expect(venueFeedbackOf("there was a queue out the door").venueIssues).toEqual(["too_crowded"]);
    expect(venueFeedbackOf("the line went out the door").venueIssues).toEqual(["too_crowded"]);
    expect(venueFeedbackOf("it was too crowded").venueIssues).toEqual(["too_crowded"]);
  });

  it("does not read a denied or plain exit form as too crowded", () => {
    expect(venueFeedbackOf("there was no line out the door").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the line wasn't out the door").venueIssues).toEqual([]);
    expect(venueFeedbackOf("we were out the door by nine").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
