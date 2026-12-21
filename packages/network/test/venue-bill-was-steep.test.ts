import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue bill was steep", () => {
  it("reads a steep bill like too expensive", () => {
    expect(venueFeedbackOf("the bill was steep").venueIssues).toEqual(["too_expensive"]);
    expect(venueFeedbackOf("prices were steep").venueIssues).toEqual(["too_expensive"]);
    expect(venueFeedbackOf("the tab was really steep").venueIssues).toEqual(["too_expensive"]);
    expect(venueFeedbackOf("steep prices at that cafe").venueIssues).toEqual(["too_expensive"]);
    expect(venueFeedbackOf("it was too expensive").venueIssues).toEqual(["too_expensive"]);
  });

  it("does not read a negated or hill steep form as too expensive", () => {
    expect(venueFeedbackOf("the bill wasn't steep").venueIssues).toEqual([]);
    expect(venueFeedbackOf("prices were not steep").venueIssues).toEqual([]);
    expect(venueFeedbackOf("no steep prices here").venueIssues).toEqual([]);
    expect(venueFeedbackOf("not steep prices at all").venueIssues).toEqual([]);
    expect(venueFeedbackOf("steep hill by the cafe").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
