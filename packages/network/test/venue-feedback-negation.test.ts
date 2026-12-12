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

test("every recognized venue noun reads the same liked, disliked and rejected", () => {
  for (const reply of [
    "loved the restaurant",
    "the restaurant was great",
    "the restaurant was lovely",
    "loved the park",
    "the park was great",
    "the coffee shop was lovely",
    "the food hall was great",
    "great restaurant",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("liked");
  }
  for (const reply of [
    "hated the patio",
    "the patio was terrible",
    "the brewery was awful",
    "hated the coffee shop",
    "the coffee shop was horrible",
    "the food hall was bad",
    "the park was terrible",
    "hated the park",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("disliked");
  }
  for (const reply of [
    "don't like that restaurant",
    "skip that brewery",
    "different restaurant next time",
    "don't like that park",
  ]) {
    expect(venueFeedbackOf(reply).notInterested, reply).toBe(true);
  }
  expect(venueFeedbackOf("it was not a great restaurant").venueSentiment).not.toBe("liked");
  expect(venueFeedbackOf("the food was great").venueSentiment).toBeUndefined();
});
