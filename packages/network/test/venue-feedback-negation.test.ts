import { expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

test("negated venue issues are not recorded as issues", () => {
  for (const reply of [
    "the place wasn't crowded at all, we had a great time",
    "it was not too loud, easy to talk",
    "not too expensive for the area",
    "there was no long line, we sat right down",
  ]) {
    const v = venueFeedbackOf(reply);
    expect(v.venueIssues, reply).toEqual([]);
    expect(v.venueSentiment, reply).not.toBe("disliked");
  }
  for (const reply of [
    "super crowded and noisy",
    "way too loud to talk",
    "too expensive for what it was",
    "not only crowded, it was loud too",
    "no seating anywhere",
    "no it was way too loud",
    "can't believe how crowded it was, never again at that place",
    "didn't realize how packed it gets",
    "no joke super crowded",
    "never been so crowded",
    "oh no way too loud",
    "no way too crowded in there",
    "fun night but no too crowded",
    "it was fun but no, too loud",
    "couldn't hear anything",
  ]) {
    expect(venueFeedbackOf(reply).venueIssues.length, reply).toBeGreaterThan(0);
  }
  expect(venueFeedbackOf("it was not a great place").venueSentiment).not.toBe("liked");
  expect(venueFeedbackOf("loved the place").venueSentiment).toBe("liked");
});
