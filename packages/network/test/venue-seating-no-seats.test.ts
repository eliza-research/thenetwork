import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";
describe("venueFeedbackOf seating", () => {
  test("no seats/chairs left is bad seating, plenty of seats is not", () => {
    expect(venueFeedbackOf("there were no seats left").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("no chairs anywhere").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("plenty of seats").venueIssues).not.toContain("bad_seating");
  });
});
