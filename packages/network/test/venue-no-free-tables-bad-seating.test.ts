import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf no free tables", () => {
  it("reads no free tables as bad seating, like no tables", () => {
    expect(venueFeedbackOf("there were no free tables").venueIssues).toEqual(["bad_seating"]);
    expect(venueFeedbackOf("no free tables at the cafe").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("there were no tables").venueIssues).toEqual(["bad_seating"]);
  });
  it("keeps free tables and a liked venue unread as bad seating", () => {
    expect(venueFeedbackOf("there were plenty of free tables").venueIssues).toEqual([]);
    expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
  });
});
