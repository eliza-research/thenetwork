import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf seating and vibe tails", () => {
  test("no chairs, no seats and no seat to find are bad seating like no seating", () => {
    expect(venueFeedbackOf("no seating at all").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("there were no chairs").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("no seats left").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("couldn't find a seat").venueIssues).toContain("bad_seating");
  });

  test("a sketchy venue and a creepy or strange vibe are wrong vibe like a sketchy spot", () => {
    expect(venueFeedbackOf("sketchy spot").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("sketchy venue").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("creepy vibe").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("strange vibe in there").venueIssues).toContain("wrong_vibe");
  });

  test("negated and positive seating/vibe mentions stay clean", () => {
    expect(venueFeedbackOf("not a sketchy venue").venueIssues).toEqual([]);
    expect(venueFeedbackOf("great chairs and a good vibe").venueIssues).toEqual([]);
  });
});
