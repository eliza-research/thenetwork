import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue couldnt get a seat", () => {
  test("venue couldnt get a seat", () => {
    expect(venueFeedbackOf("Couldn't get a seat").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("Couldn't get a table").venueIssues).toContain("bad_seating");
  });
});
