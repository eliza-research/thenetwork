import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue ears ringing", () => {
  test("ears ringing / shout to be heard is too loud", () => {
    expect(venueFeedbackOf("My ears are still ringing").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("Had to shout to be heard").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
