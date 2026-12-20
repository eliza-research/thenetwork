import { expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

test("reads blaring music as too-loud venue feedback", () => {
  for (const text of ["the music was blaring", "blaring music the whole time", "the speakers were blaring"]) {
    const feedback = venueFeedbackOf(text);
    expect(feedback.venueIssues).toContain("too_loud");
    expect(feedback.venueSentiment).toBe("disliked");
  }
});

test("keeps negated and liked venue feedback unchanged", () => {
  expect(venueFeedbackOf("the music was not blaring").venueIssues).toEqual([]);
  expect(venueFeedbackOf("the music wasn't blaring").venueIssues).toEqual([]);
  expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
});
