import { expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

test("cost an arm and a leg reads as too-expensive venue feedback", () => {
  for (const reply of [
    "it cost an arm and a leg",
    "dinner cost me an arm and a leg",
    "the drinks cost an arm and a leg",
  ]) {
    const v = venueFeedbackOf(reply);
    expect(v.venueIssues, reply).toEqual(["too_expensive"]);
    expect(v.venueSentiment, reply).toBe("disliked");
  }
  for (const reply of [
    "it did not cost an arm and a leg",
    "it didn't cost an arm and a leg",
  ]) {
    expect(venueFeedbackOf(reply).venueIssues, reply).toEqual([]);
  }
  expect(venueFeedbackOf("the place was cozy").venueSentiment).toBe("liked");
});
