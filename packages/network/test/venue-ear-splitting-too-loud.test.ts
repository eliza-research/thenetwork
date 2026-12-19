import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("ear-splitting venue feedback", () => {
  it("reads an ear-splitting venue as too loud, like a deafening one", () => {
    expect(venueFeedbackOf("the bar was deafening").venueIssues).toEqual(["too_loud"]);
    expect(venueFeedbackOf("the music was ear-splitting").venueIssues).toEqual(["too_loud"]);
    expect(venueFeedbackOf("the music was ear-splitting").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("it was ear splitting in there").venueIssues).toEqual(["too_loud"]);
  });

  it("does not read a negated or cozy venue as too loud", () => {
    expect(venueFeedbackOf("it was not ear-splitting").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the place was cozy").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
